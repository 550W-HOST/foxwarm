import { useMemberNode } from '../useMemberNode'
import { canWork, isMember } from '../memberAccess'
import { externalContextUsage, externalRuntimeLabel, isExternalRuntime } from '../agentCreation'
import { sessionAgent, useAgentFrozen } from '../agentTransfers'
import { getLastSessionFailure } from '../sessionNotices'
import { getClientMessageId } from '../chatHistoryState'
import { conversationQuery } from '../preparedChatHistory'
import { isKnownCommand } from '../commandIngress'
import { confirmDelivered, recoverPendingSend, useSessionSendState } from '../composerSubmissions'
import { CONVERSATION_PAGE, CONVERSATION_WINDOW, useConversationPages } from './useConversationPages'
import { CONTINUOUS_HISTORY_PAGE_SIZE, CONTINUOUS_HISTORY_WINDOW_SIZE, type Following, type HistoryMode, type ReaderRange } from '../continuousHistory'
import { useContentBeforeResize } from '../contentResize'
import { holdReadingPlace, readingPlaceChange, type MeasuredRow, type ReadingPlace } from '../chatReadingPlace'
import { findReadingLine, readingLineInPlace, restoreReadingLine, type ReadingLine } from '../chatReadingLine'
import { historyModeForTimelineView, useMobileChatViewport, type TimelineView } from '../chatPreferences'
import { Component, memo, type ReactNode, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { SquarePen, ChevronDown, ChevronUp, MessageSquareText, NotebookText, PanelRight, SquareTerminal, X } from 'lucide-react'
import { API_BASE_PATH } from '../config'
import ChatComposer, { type InsertQuote } from './ChatComposer'
import { MessageQuoteContext, type MessageQuoteController } from './MessageQuote'
import { ReferenceLinksContext, type ReferenceLinks } from './referenceLinks'
import TimelineSelectionBar from './SelectionActionBar'
import { formatQuoteReference, messageQuoteReference, parseQuoteReference, type QuoteReference } from '../messageQuote'
import type { ModelDefaults, ModelOption } from './ModelPicker'
import { ChatTimelineSpace } from '../chatTimelineSpace'
import ChatTimeline, { EMPTY_TIMELINE_RENDER_WINDOW_STATE, TIMELINE_WINDOW_START, type TimelineRenderWindow, type TimelineRenderWindowState } from './ChatTimeline'
import { findRenderedMatchRanges, renderedOrdinal } from './renderedMatches'
import { findSearchSurface, findSessionSearchMatches, projectSessionSearchFields, type SearchField, type SessionSearchMatch } from './chatSessionSearch'
import { ExecLinkContext, counterpartRole, findExecLink, findExecLinkMessageIndex, flashExecLink, indexExecLinks, type ExecLinkController, type ExecLinkRole } from './execLinks'
import { beginJump, formatReference, useMessageRevealRequests } from '../globalSearch'
import { useSessionFind } from './useSessionFind'
import { formatCount } from '../i18n/format'
import ContextScrollbar from './ContextScrollbar'
import ConversationTurnRail from './ConversationTurnRail'
import { ActiveContextUsageLabel } from './ContextUsageLabel'
import { useConversationTurns } from '../useConversationTurns'
import { CONTEXT_SCROLLBAR_SETTINGS_EVENT, TURN_RAIL_SETTINGS_EVENT, readContextScrollbarSettings, readShowTurnRail, readTurnRailRange } from '../contextScrollbarSettings'
import type { CodeCommitTarget } from '../commitMarker'
import ContentHeader from './ContentHeader'
import { useBelowTabStrip } from './WorkbenchPaneContext'
import ArchivedSessionBar from './ArchivedSessionBar'
import TimelineViewSwitch from './TimelineViewSwitch'
import RunningCommands from './RunningCommands'
import { QueuedMessageActionsContext, type QueuedMessageAction } from './MessageDeliveryNote'
import { QueuedEvents } from './QueuedEvents'
import { isQueuedEvent, queuedCardView } from './queuedEventModel'
import ProcessingStatus, { canContinueSession, QueuedMessageStatus } from './ProcessingStatus'
import { isEffortChangeMessage, isInternalTimelineMessage, type Message } from './chatShared'
import { buildStreamingAssistantMessage } from '../streamingAssistantDraft'
import { useChatConversationSync } from './useChatConversationSync'
import { WebUiImageSessionContext } from './ImageParts'
import { isRuntimeStateInactiveName, isSessionTurnActive } from '../sessionRuntimeState'
import SessionDebugModal from './SessionDebugModal'
import { ToolCallActivityContext } from './ToolCallActivityContext'
import { ToolScriptProgressContext } from './ToolScriptProgressContext'
import { SentVersionContext } from './SentVersionDialog'
import { FailureRetryContext, OpenModelSettingsContext, type FailureRetry } from './SystemEventCard'
import { ConnectionCardContext, type ConnectionCardHost } from '../connectionNeed'
import { getTurnKind } from '../conversationTurns'
import { ThreadCardHeightContext } from './useThreadCardHeightTransition'
import { isSessionTurnIncomplete } from '../../../shared/src/sessionContinuation'
import ChatHeaderSubtitle, { type ChatHeaderNodeLaunch } from './ChatHeaderSubtitle'
import { useI18n } from '../i18n/react'
import { sessionDisplayTitle } from '../sessionTitle'
import { useChildView, usePlainPresentation } from '../plainPresentation'
import { createLatestRequestGate, loadPageOnce, MODEL_OPTIONS_CHANGED_EVENT, refreshModelOptions, runLatestModelOptionsRequest } from '../modelOptionsLoader'
import { hasBrief, useBriefDocument, useBriefUnread } from '../sessionBrief'
import { BriefReader, type BriefActions } from './SessionBrief'
import SessionUiSettingsMenu from './SessionUiSettingsMenu'
import SessionPanel, { type SessionPanelProps } from './SessionPanel'
import SessionPanelLayout from './SessionPanelLayout'
import { updateSessionPanelPreference, useSessionPanelOpen } from '../sessionPanel'
import { modalUiActive, shortcutPlatform, workbenchShortcut, workbenchShortcutLabel } from '../workbenchShortcuts'
import SessionReviewBar, { ReviewBlockContext } from './SessionReviewBar'
import { requestSessionReview } from '../proposals'
import { requestNodeDirectoryRefresh } from '../useNodeDirectory'
import { reportsNodeUnavailable } from '../nodeTargets'
import { SessionQuestionsContext, useSessionQuestions } from '../sessionQuestionsState'
import { listenSessionDockRequests } from '../sessionDockRequests'
import { QuestionCardRevealContext, QuestionDock } from './QuestionCard'
import type { QuestionRecord } from '../sessionQuestions'
import {
  CHAT_BOTTOM_FOLLOW_REJOIN_THRESHOLD_PX,
  CHAT_MESSAGE_ANCHOR_ATTRIBUTE,
  CHAT_MESSAGE_ANCHOR_SELECTOR,
  CONTEXT_SCROLLBAR_ANCHOR_ATTRIBUTE,
  chooseChatViewportState,
  getChatViewportAnchorAdjustment,
  getChatViewportAnchorSeq,
  getMessageStableKey,
  getMessageViewportAnchorKey,
  getOpeningChatViewportState,
  getStoredChatViewportState,
  storeChatViewportState,
  updateChatBottomFollow,
  type ChatViewportState,
} from '../chatViewportState'
import { tooltip } from '../tooltip'

function getAsrStreamUrl() {
  const base = `${window.location.origin}${API_BASE_PATH}/asr/stream`
  return base.replace(/^http/i, 'ws')
}

const NO_RUNNING_TOOL_CALLS = { running: new Set<string>(), finished: new Set<string>() }
const ASR_CONTEXT_MAX_CHARS = 2400
const ASR_CONTEXT_MAX_MESSAGES = 8
const DEFAULT_VISIBLE_TIMELINE_MESSAGES = 100
const HISTORY_PRELOAD_DISTANCE_PX = 500
// Fast momentum covers 500px before a page can arrive, so pages are asked for this many screens ahead.
const HISTORY_PAGING_SCREENS = 3
// A page of folded work can be shorter than the reader scrolls in a moment. Beyond the 500px, one scroll
// asks for no more than this many pages in a row that leave the edge near.
const HISTORY_PAGES_AHEAD = 2
const historyPagingDistance = (container: HTMLElement) => Math.max(HISTORY_PRELOAD_DISTANCE_PX, container.clientHeight * HISTORY_PAGING_SCREENS)
// The committed timeline mounts derived items (rows, counted groups, Activities), not source
// messages: the newest items or those around a target, then bounded pieces as the reader
// approaches an edge, keeping a 500px buffer.
const TIMELINE_WINDOW_INITIAL_ITEMS = 24
const TIMELINE_WINDOW_STEP_ITEMS = 16
const TIMELINE_WINDOW_TARGET_BEFORE_ITEMS = 12
const INITIAL_TIMELINE_WINDOW: TimelineRenderWindow = { key: null, before: TIMELINE_WINDOW_INITIAL_ITEMS }
// Longer than the gap between the scroll events of a wheel, trackpad or touch scroll.
const READER_SCROLL_IDLE_MS = 150
const STALE_SCROLL_MS = 300
const SEARCH_HISTORY_STORAGE_KEY = 'foxwarm.chat.search-history'
const SEARCH_HISTORY_LIMIT = 20

function readSearchHistory(): string[] {
  try {
    const raw = window.localStorage.getItem(SEARCH_HISTORY_STORAGE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((value): value is string => typeof value === 'string' && value.trim().length > 0).slice(0, SEARCH_HISTORY_LIMIT)
  } catch {
    return []
  }
}

function writeSearchHistory(history: string[]): void {
  try {
    window.localStorage.setItem(SEARCH_HISTORY_STORAGE_KEY, JSON.stringify(history))
  } catch {
    // Browser storage can be unavailable or full; Search remains usable in memory.
  }
}

function getSelectedFindText(): string | null {
  const activeElement = document.activeElement
  if (activeElement instanceof HTMLInputElement || activeElement instanceof HTMLTextAreaElement) {
    const start = activeElement.selectionStart
    const end = activeElement.selectionEnd
    if (start !== null && end !== null && start !== end) return activeElement.value.slice(start, end)
  }

  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null
  const text = selection.toString()
  return text || null
}

/** A jump to one message or row, whichever way it starts: Find, a message link or quote, an execId
 * link, the turn scrollbar, the overview or the question dock. */
interface ChatJump {
  /** The target among the mounted rows. `reached`: `seq` is among them, though maybe folded into another row. */
  find: (timeline: HTMLElement, reached: boolean) => Element | Range | null
  /** The target's message. Continuous history loads the pages around one that isn't loaded. */
  seq?: number
  /** The loaded message to mount, for a target that has no `seq`. */
  index?: number
  /** Tries the mounted rows at once, before anything is mounted. */
  direct?: boolean
  /** Needs `seq` itself: rows around a gap don't stand for it, and a failed load returns to the latest messages. */
  exact?: boolean
  /** `all` mounts the whole loaded history; `timeline` leaves the loaded range the timeline shows. */
  rows?: 'all' | 'timeline'
  /** `context` keeps some lines above the target in view; a number puts that fraction of it at the very top. */
  place?: 'context' | number
  flash?: boolean
  settle?: (shown: boolean) => void
}

interface PendingJump extends ChatJump {
  /** The render this jump waits for. */
  revision: number
  /** Its message was asked to mount, and the Archive pages around it to load. */
  mounted: boolean
  page?: 'loading' | 'loaded'
}

/** The row that shows message `seq`. A row folded into an activity group resolves to the mounted
 * row that contains it, also when no later row is there to bound it but the timeline is known to
 * reach it. A tool result belongs to its call's row. Text that Conversation shows apart from, or
 * inside, its message's Activity is its own destination. */
function findMessageRow(timeline: HTMLElement, seq: number, reached: boolean): HTMLElement | null {
  const sources = Array.from(timeline.querySelectorAll<HTMLElement>(`[data-quote-source="${seq}"]`))
  // The reply's text row, else its image row, else the collapsed Activity's preview, else the
  // text inside an open Activity.
  const bodies = sources.filter(element => element.hasAttribute('data-conversation-body'))
  const own = bodies.find(element => element.querySelector('.foxwarm-assistant-message-card'))
    ?? bodies[0]
    ?? sources.find(element => element.hasAttribute('data-conversation-preview'))
    ?? sources.find(element => element.closest('[data-activity-details]') && element.querySelector('.foxwarm-assistant-message-card'))
    ?? sources[0]?.closest<HTMLElement>(CHAT_MESSAGE_ANCHOR_SELECTOR)
  if (own) return own
  const folded = timeline.querySelector<HTMLElement>(`[data-activity-target="${seq}"]`)
  if (folded) return folded
  let target: HTMLElement | null = null
  for (const element of timeline.querySelectorAll<HTMLElement>(CHAT_MESSAGE_ANCHOR_SELECTOR)) {
    const anchorSeq = Number(/^seq-.+-(\d+)$/.exec(element.getAttribute('data-chat-message-anchor-key') || '')?.[1])
    if (!Number.isFinite(anchorSeq)) continue
    if (anchorSeq <= seq) target = element
    if (anchorSeq >= seq) return target
  }
  return reached ? target : null
}

/** A question's timeline card, once mounted. */
const findQuestionCard = (timeline: HTMLElement | null, questionId: string): HTMLElement | null =>
  timeline?.querySelector<HTMLElement>(`[data-ask-user-card="${CSS.escape(questionId)}"]`) ?? null

/** The message a search field's row mounts from: the start of the group it is folded into. */
const fieldMountIndex = (field: SearchField): number => field.groupKey && ['call', 'response', 'reasoning', 'system'].includes(field.surface)
  ? Math.min(field.sourceIndex, field.groupStartIndex ?? field.sourceIndex) : field.sourceIndex

// Capture immediately before React mutates the old history DOM, not when a request starts.
class HistoryCommit extends Component<{ revision: unknown; beforeCommit: () => void; children: ReactNode }> {
  getSnapshotBeforeUpdate(previous: Readonly<{ revision: unknown }>) {
    if (previous.revision !== this.props.revision) this.props.beforeCommit()
    return null
  }
  componentDidUpdate() {}
  render() { return this.props.children }
}

type ProtectedHistoryRange = { startKey: string; endKey: string }

type PendingViewportRestore =
  | { kind: 'state'; state: ChatViewportState; interactionVersion: number }
  | {
      kind: 'prepend'
      protectedRange: ProtectedHistoryRange | null
      reply?: { element: HTMLElement; offset: number }
      anchors: Array<{ messageKey: string; offsetPx: number }>
      scrollTop: number
      scrollHeight: number
      interactionVersion: number
    }

function getMessagePlainText(message: Message): string {
  return message.parts
    .map((part) => part.text?.trim() || '')
    .filter(Boolean)
    .join('\n')
    .trim()
}

function buildAsrContext(messages: Message[], draftText: string): string {
  const recentMessages = messages
    .filter((message) => (message.role === 'user' || message.role === 'model') && !message.__meta?.temporary)
    .map((message) => ({
      role: message.role,
      text: getMessagePlainText(message),
    }))
    .filter((message) => Boolean(message.text))
    .slice(-ASR_CONTEXT_MAX_MESSAGES)

  const blocks = recentMessages.map((message) => (
    `${message.role === 'user' ? 'User' : 'Assistant'}: ${message.text}`
  ))

  const trimmedDraft = draftText.trim()
  if (trimmedDraft) {
    blocks.push(`Current draft: ${trimmedDraft}`)
  }

  let combined = blocks.join('\n\n').trim()
  if (combined.length <= ASR_CONTEXT_MAX_CHARS) {
    return combined
  }

  combined = combined.slice(combined.length - ASR_CONTEXT_MAX_CHARS)
  const newlineIndex = combined.indexOf('\n')
  if (newlineIndex > 0 && newlineIndex < 200) {
    combined = combined.slice(newlineIndex + 1)
  }

  return `[recent session context]\n${combined}`
}

interface ChatProps {
  sessionId: string
  searchShortcutActive?: boolean
  canonicalSessionId?: string
  sessionDisplayName?: string
  /** This Session's earlier IDs, one per line, as the App's Session list knows them. */
  sessionAliases?: string
  webUiIdentityMode?: boolean
  /**
   * `simple`: the simple-mode page, which supplies its own header and the content above the
   * input. `readonly`: a view of another conversation without composer, header or controls.
   */
  surface?: 'workbench' | 'simple' | 'readonly'
  /** Replaces the question dock above the input (simple mode's topic dock and progress cards). */
  aboveInput?: ReactNode
  /** Receives the time of the latest message the user wrote among the loaded history. */
  onLatestUserInput?: (timestamp: number) => void
  onBack?: () => void
  onNewSession?: () => Promise<void>
  onOpenTerminal?: () => void
  onOpenCode?: () => void
  onOpenCodeFile?: (filePath: string, lines?: { startLine?: number; endLine?: number }, target?: { nodeId: string; resolvedPath: string }) => void
  onOpenCodeCommit?: (target: CodeCommitTarget) => void | Promise<void>
  onOpenModelSettings?: () => void
  /** Opens Management › Connected services, from the Cloudflare card. */
  onOpenConnections?: () => void
  /** Opens another Session as the Sidebar would; the header's parent link uses it. */
  onOpenSession?: (sessionId: string) => void
  /** A Session a command opened (`/session new`); without it Chat uses `onOpenSession`. */
  onOpenCommandSession?: (sessionId: string, parentSessionId: string | null, agentId: string | null) => void
  /** Shows a message or summary the timeline no longer holds (`msg#N`, `B#N`); without it Chat says so. */
  onOpenHistoryReference?: (sessionId: string, reference: string) => void
  /** A known Session's display name, for the header's parent link. */
  resolveSessionName?: (sessionId: string) => string | null | undefined
  /** Code and terminal launch from the header's Node label. */
  nodeLaunch?: ChatHeaderNodeLaunch
  briefActions?: BriefActions & { openPane: () => void }
  /** Gives this Chat a Session panel (desktop App only). */
  sessionPanel?: Pick<SessionPanelProps, 'onOpenSession' | 'resolveSession'>
  sendKeyMode?: 'modEnter' | 'enter'
  historyMode?: HistoryMode
  timelineView?: TimelineView
  showUsageBadge?: boolean
  showUserMessageMetadata?: boolean
  showInterAgentMessages?: boolean
  onShowInterAgentMessagesChange?: (enabled: boolean) => void
  showCommentary?: boolean
  onShowCommentaryChange?: (enabled: boolean) => void
  fullWidth?: boolean
  onFullWidthChange?: (enabled: boolean) => void
  onSendKeyModeChange?: (mode: 'modEnter' | 'enter') => void
  onTimelineViewChange?: (mode: TimelineView) => void
  onShowUsageBadgeChange?: (enabled: boolean) => void
  onShowUserMessageMetadataChange?: (enabled: boolean) => void
}

type StreamingAsrSession = {
  sendAudioChunk: (chunk: ArrayBuffer) => void
  stop: () => void
  cancel: () => void
}

const Chat = memo(function Chat({ sessionId, searchShortcutActive = true, canonicalSessionId, sessionDisplayName, sessionAliases = '', webUiIdentityMode = false, surface = 'workbench', aboveInput, onLatestUserInput, onBack, onNewSession, onOpenTerminal, onOpenCode, onOpenCodeFile, onOpenCodeCommit, onOpenModelSettings, onOpenConnections, onOpenSession, onOpenCommandSession, onOpenHistoryReference, resolveSessionName, nodeLaunch, briefActions, sessionPanel, sendKeyMode = 'modEnter', timelineView = 'conversation', historyMode: sourceMode = historyModeForTimelineView(timelineView), showUsageBadge = true, showUserMessageMetadata = false, showInterAgentMessages = true, onShowInterAgentMessagesChange = () => {}, showCommentary = true, onShowCommentaryChange = () => {}, fullWidth = true, onFullWidthChange = () => {}, onSendKeyModeChange = () => {}, onTimelineViewChange = () => {}, onShowUsageBadgeChange = () => {}, onShowUserMessageMetadataChange = () => {} }: ChatProps) {
  const { t } = useI18n()
  const viewportSessionId = canonicalSessionId || sessionId
  const readOnly = surface === 'readonly'
  const workbench = surface === 'workbench'
  // Controls that act on the Session: none for a scoped identity or a read-only view.
  const noControls = webUiIdentityMode || readOnly
  const plainPresentation = usePlainPresentation()
  // Administrator only: a compaction card's review action goes to this Session's review bar.
  const reviewBlock = useMemo(() => webUiIdentityMode || isMember() || !workbench ? null : (blockId: number) => requestSessionReview(viewportSessionId, `B#${blockId}`), [viewportSessionId, webUiIdentityMode, workbench])
  const shouldAutoScrollRef = useRef(true)
  const conversation = timelineView === 'conversation'
  const childView = useChildView()
  const historyWindowSize = conversation ? CONVERSATION_WINDOW : CONTINUOUS_HISTORY_WINDOW_SIZE
  const historyPageSize = conversation ? CONVERSATION_PAGE : CONTINUOUS_HISTORY_PAGE_SIZE
  const initialContinuousAnchorSeq = useMemo(() => getChatViewportAnchorSeq(getStoredChatViewportState(viewportSessionId, 'continuous')), [viewportSessionId, conversation])
  const tailRowCountRef = useRef(historyWindowSize)
  // Whether the reader of the continuous history follows its end. While another view shows, new
  // messages still join that history, and its saved position says where the reader is.
  const historyFollowing = useMemo(() => ({
    get current(): Following {
      return (currentHistoryRef.current.mode === 'continuous' ? shouldAutoScrollRef.current
        : getStoredChatViewportState(viewportSessionId, 'continuous')?.kind !== 'anchor') && tailRowCountRef.current
    },
  }), [viewportSessionId])
  const projection = conversation ? conversationQuery(showCommentary, showInterAgentMessages, showUsageBadge, plainPresentation, !!childView) : null
  const [expandedLive, setExpandedLive] = useState(false)
  const sync = useChatConversationSync(sessionId, webUiIdentityMode, projection, expandedLive, conversation ? undefined : initialContinuousAnchorSeq, historyFollowing)
  const readerSeq = useRef<() => number | undefined>(() => undefined)
  const pendingPrepend = useRef<() => ReaderRange | null>(() => null)
  const display = useConversationPages(sessionId, projection, initialContinuousAnchorSeq, historyFollowing, sync, readerSeq, pendingPrepend)
  const tail = conversation ? display.tail : undefined
  const { continuousMessages, continuousHistoryReady, archivePage, loadArchivePage } = conversation ? display : sync
  const {
    messages: activeMessages, windowedHistory, queuedMessages, queueFooterCount, queuedOmitted, pendingSend, sessionRecord, sessionMissing, sessionBusy, sessionQueueLength,
    persistentMemorySnapshot, memorySize, streamingAssistantDraft, toolScriptProgress, toolCallActivity,
    historyLoaded, isFullHistoryLoaded, earlierHistoryError, connectionState, reconnectCountdown, stateUnavailableReason,
    pendingControl, controlFeedback, loading, retryEarlierHistory, sendMessage, sendSessionCommand, changeQueuedMessage, mergeConfirmedSettings, changeAcpSelection,
  } = sync
  const memberNode = useMemberNode(sessionId, isMember() && workbench && !noControls && canWork(sessionRecord?.agent) ? sessionRecord?.currentNode : null, sessionRecord?.cwd)
  const headerLaunch = !isMember() ? nodeLaunch : nodeLaunch && memberNode ? {
    ...nodeLaunch, resolveNode: () => memberNode.target, onRefresh: memberNode.refresh,
  } : undefined
  const historyMode = windowedHistory ? 'continuous' : sourceMode
  // A remote Node's state can change without a notice (Providers have none): sending to it, and a
  // tool that found it unavailable, reread the page's Node directory.
  const watchesNode = !isMember() && !noControls && !!sessionRecord?.currentNode && sessionRecord.currentNode !== 'master'
  const handleSend = useCallback(async (input: Parameters<typeof sendMessage>[0]) => {
    try { return await sendMessage(input) } finally { if (watchesNode) requestNodeDirectoryRefresh() }
  }, [sendMessage, watchesNode])
  const nodeProblemSeqRef = useRef(0)
  useEffect(() => {
    if (!watchesNode) return
    if (tail) {
      const seq = tail.controls.nodeUnavailableSeq ?? 0
      if (seq > nodeProblemSeqRef.current) { nodeProblemSeqRef.current = seq; requestNodeDirectoryRefresh() }
      return
    }
    for (const message of activeMessages.slice(-6)) {
      const seq = Number(message.__meta?.seq) || 0
      if (message.role !== 'tool' || seq <= nodeProblemSeqRef.current) continue
      if (!reportsNodeUnavailable(JSON.stringify(message.parts ?? ''))) continue
      nodeProblemSeqRef.current = seq
      requestNodeDirectoryRefresh()
    }
  }, [activeMessages, watchesNode, tail])
  // Plain presentation: after an interruption, one action asks for what is done so far, as an ordinary message.
  const askForResults = useCallback(() => { void handleSend({ text: t('status.plain.askForResultsMessage'), attachments: [] }) }, [handleSend, t])
  const messages = historyMode === 'continuous' ? continuousMessages : activeMessages
  useEffect(() => {
    if (!onLatestUserInput) return
    let latest = tail?.controls.latestUserInputAt ?? 0
    for (const message of activeMessages) {
      const meta = message.__meta
      // Input someone typed or answered, not runtime notices delivered as user rows.
      if (message.role === 'user' && (meta?.sender || meta?.clientMessageId || meta?.questionAnswer) && typeof meta?.timestamp === 'number') latest = Math.max(latest, meta.timestamp)
    }
    if (latest) onLatestUserInput(latest)
  }, [activeMessages, onLatestUserInput, tail])
  const [continuousWindowKey, setContinuousWindowKey] = useState<string | null>(null)
  // Rows mounted from `continuousWindowKey` on while the reader scrolls down, beyond the usual window.
  const [continuousWindowHold, setContinuousWindowHold] = useState<{ sessionId: string; key: string; count: number } | null>(null)
  const heldRowCount = continuousWindowHold?.sessionId === viewportSessionId && continuousWindowHold.key === continuousWindowKey ? continuousWindowHold.count : 0
  // How many of the newest rows a reader at the end needs: folded work can take more than the usual
  // window to fill the view.
  const [continuousTail, setContinuousTail] = useState({ sessionId: viewportSessionId, count: 0 })
  const tailRowCount = Math.max(historyWindowSize, continuousTail.sessionId === viewportSessionId ? continuousTail.count : 0)
  tailRowCountRef.current = tailRowCount
  const [continuousProtectedRange, setContinuousProtectedRange] = useState<ProtectedHistoryRange | null>(null)
  // The window belongs to one Session and history mode; a change mounts the newest items in
  // the same render, before any restore reads the new timeline.
  const timelineWindowOwner = `${viewportSessionId}\n${historyMode}`
  const space = useMemo(() => conversation && historyMode === 'continuous' ? new ChatTimelineSpace() : null, [conversation, timelineWindowOwner])
  useLayoutEffect(() => () => space?.dispose(), [space])
  const timelineWindowOwnerRef = useRef(timelineWindowOwner)
  timelineWindowOwnerRef.current = timelineWindowOwner
  const [timelineWindowEntry, setTimelineWindowEntry] = useState({ owner: timelineWindowOwner, window: INITIAL_TIMELINE_WINDOW })
  const timelineWindow = timelineWindowEntry.owner === timelineWindowOwner ? timelineWindowEntry.window : INITIAL_TIMELINE_WINDOW
  const setTimelineWindow = useCallback((update: TimelineRenderWindow | ((current: TimelineRenderWindow) => TimelineRenderWindow)) => {
    setTimelineWindowEntry(entry => {
      const owner = timelineWindowOwnerRef.current
      const current = entry.owner === owner ? entry.window : INITIAL_TIMELINE_WINDOW
      const next = typeof update === 'function' ? update(current) : update
      return next === entry.window && entry.owner === owner ? entry : { owner, window: next }
    })
  }, [])
  // Counts pieces mounted above the reader; each is a prepend for `HistoryCommit`.
  const [timelineWindowPrepends, setTimelineWindowPrepends] = useState(0)
  const timelineWindowStateRef = useRef<TimelineRenderWindowState>({ ...EMPTY_TIMELINE_RENDER_WINDOW_STATE })
  const timelineFillFrameRef = useRef<number | null>(null)
  const archiveLoadingRef = useRef(false)
  archiveLoadingRef.current = historyMode === 'continuous' && archivePage.loading
  const currentHistoryRef = useRef({ mode: historyMode, messages })
  currentHistoryRef.current = { mode: historyMode, messages }
  const continuousWindowRangeRef = useRef({ start: 0, count: historyWindowSize })
  const continuousWindowAtLatestRef = useRef(true)
  const [layout, setLayout] = useState({ isMobile: true, compactModelSelector: true, compactNodePicker: true, compactComposer: false })
  const layoutRef = useRef(layout)
  const { isMobile, compactModelSelector, compactNodePicker, compactComposer } = layout
  const mobileUi = useMobileChatViewport()
  // The Session panel: docked while this Chat is wide enough and the browser-wide preference is
  // open; in a narrower Chat it floats, only after this Chat's own toggle.
  const panelEnabled = !!sessionPanel && !!briefActions && workbench && !mobileUi
  const [panelDocks, setPanelDocks] = useState<boolean | null>(null)
  const [panelFloating, setPanelFloating] = useState(false)
  const panelOpen = useSessionPanelOpen()
  const panelMode = !panelEnabled || panelDocks === null ? null : panelDocks ? panelOpen ? 'docked' : null : panelFloating ? 'floating' : null
  const panelToggleRef = useRef<HTMLButtonElement>(null)
  const changePanelDocks = useCallback((docks: boolean) => {
    setPanelDocks(docks)
    if (docks) setPanelFloating(false)
  }, [])
  const closeFloatingPanel = useCallback(() => setPanelFloating(false), [])
  const togglePanel = useCallback(() => {
    if (panelDocks) updateSessionPanelPreference(current => ({ open: !current.open }))
    else if (panelDocks === false) setPanelFloating(floating => !floating)
  }, [panelDocks])
  useEffect(() => {
    if (!panelEnabled || !searchShortcutActive) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (workbenchShortcut(event, shortcutPlatform()) !== 'toggle-session-panel' || modalUiActive()) return
      event.preventDefault()
      if (!event.repeat) togglePanel()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [panelEnabled, searchShortcutActive, togglePanel])
  const [briefOpen, setBriefOpen] = useState(false)
  const briefId = sessionRecord?.id || sessionId
  const briefUnread = useBriefUnread(briefId, sessionRecord?.brief)
  useBriefDocument(!readOnly && searchShortcutActive && sessionRecord?.brief && !panelMode && !briefOpen ? briefId : null, undefined, true)
  const showBrief = hasBrief(sessionRecord?.brief)
    ? mobileUi || webUiIdentityMode || !briefActions ? () => setBriefOpen(true) : briefActions.openPane
    : undefined
  const [creatingSession, setCreatingSession] = useState(false)
  const [followingBottom, setFollowingBottom] = useState(true)
  const [showScrollTopButton, setShowScrollTopButton] = useState(false)
  // On a phone the button covers text, so it is there only while the reader heads up.
  const [headingUp, setHeadingUp] = useState(false)
  const headingUpTimerRef = useRef(0)
  useEffect(() => () => window.clearTimeout(headingUpTimerRef.current), [])
  const [showDebugInfo, setShowDebugInfo] = useState(false)
  const [asrAvailable, setAsrAvailable] = useState(false)
  const [modelCatalog, setModelCatalog] = useState<(ModelDefaults & { models: ModelOption[] }) | null>(null)
  const modelOptions = modelCatalog?.models ?? []
  const [modelBusy, setModelBusy] = useState(false)
  const [modelsRefreshing, setModelsRefreshing] = useState(false)
  const [modelError, setModelError] = useState<string | null>(null)
  const [showFullTimeline, setShowFullTimeline] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchMatchId, setSearchMatchId] = useState<string | null>(null)
  // Find reads the loaded messages, or the whole Session once asked to, until it closes.
  const [findWholeSession, setFindWholeSession] = useState(false)
  const searchInputRef = useRef<HTMLInputElement>(null)
  // The Session options button when Search was opened from its menu, whose row is gone by the time
  // Search closes. Null when the shortcut opened it.
  const searchReturnFocusRef = useRef<HTMLElement | null>(null)
  // The selected match on screen, where a Find step scrolls.
  const searchRangeRef = useRef<Range | null>(null)
  const searchHistoryRef = useRef<string[]>([])
  const searchHistoryIndexRef = useRef<number | null>(null)
  const searchHistoryDraftRef = useRef('')
  const searchHighlightName = `foxwarm-chat-search-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
  const parentSessionId = sessionRecord?.parentSessionId || null
  // The frozen state and its Unfreeze follow the Agent that owns the Session now, not an old
  // link's prefix: the loaded record, else an alias the caller already resolved.
  const ownerAgent = sessionRecord ? sessionRecord.agent || sessionAgent(sessionRecord.id) : canonicalSessionId && canonicalSessionId !== sessionId ? sessionAgent(canonicalSessionId) : null
  const headerParent = parentSessionId ? {
    id: parentSessionId,
    label: resolveSessionName?.(parentSessionId) || parentSessionId,
    onOpen: onOpenSession ? () => onOpenSession(parentSessionId) : undefined,
  } : null
  const sentVersionEnabled = sessionRecord?.textRedaction === true
  const sentVersion = useMemo(() => ({ sessionId, enabled: sentVersionEnabled }), [sessionId, sentVersionEnabled])
  const chatMessageContainerId = `foxwarm-chat-messages-${useId()}`

  const messagesContainerRef = useRef<HTMLDivElement>(null)
  const messagesContentRef = useRef<HTMLDivElement>(null)
  const committedTimelineRef = useRef<HTMLDivElement>(null)
  const [contextScrollbarSettings, setContextScrollbarSettings] = useState(readContextScrollbarSettings)
  const [turnRailSetting, setTurnRailSetting] = useState(readShowTurnRail)
  const [turnRailRange, setTurnRailRange] = useState(readTurnRailRange)
  const showMinimap = timelineView !== 'conversation' && contextScrollbarSettings.showMinimap
  // Conversation's turn scrollbar replaces the native scrollbar while its index is loading
  // or loaded; with no turns or no index the native scrollbar returns.
  const turnRailEnabled = timelineView === 'conversation' && turnRailSetting
  // New turns are in the model's context, or among the loaded rows once compacted out of it.
  const recentMessages = useMemo(() => windowedHistory ? activeMessages : [...activeMessages, ...messages], [activeMessages, messages, windowedHistory])
  const conversationTurns = useConversationTurns(sessionId, turnRailEnabled && historyMode === 'continuous', recentMessages, sessionRecord?.historyVersion ?? 0, display)
  const railTurns = conversationTurns.turns
  const showTurnRail = turnRailEnabled && historyMode === 'continuous' && !conversationTurns.failed && (railTurns === null || railTurns.length > 0)
  const showScrollbar = timelineView === 'conversation' ? !showTurnRail : contextScrollbarSettings.showScrollbar
  // Hidden inter-agent messages fold into activity, so their turns leave the rail too.
  const railTurnsShown = useMemo(() => railTurns && !showInterAgentMessages ? railTurns.filter(turn => turn.kind === 'user') : railTurns, [railTurns, showInterAgentMessages])
  useEffect(() => {
    const sync = () => { setContextScrollbarSettings(readContextScrollbarSettings()); setTurnRailSetting(readShowTurnRail()); setTurnRailRange(readTurnRailRange()) }
    window.addEventListener(CONTEXT_SCROLLBAR_SETTINGS_EVENT, sync)
    window.addEventListener(TURN_RAIL_SETTINGS_EVENT, sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(CONTEXT_SCROLLBAR_SETTINGS_EVENT, sync)
      window.removeEventListener(TURN_RAIL_SETTINGS_EVENT, sync)
      window.removeEventListener('storage', sync)
    }
  }, [])

  const belowTabStrip = useBelowTabStrip()
  const chatRootRef = useRef<HTMLDivElement>(null)
  const conversationRef = useRef<HTMLDivElement>(null)
  const pendingUserLeaveBottomRef = useRef(false)
  const touchDragRef = useRef<{ origin: number; last: number; target: EventTarget } | null>(null)
  const handleTouchEnd = useCallback(() => {
    const target = touchDragRef.current?.target
    target?.removeEventListener('touchend', handleTouchEnd)
    target?.removeEventListener('touchcancel', handleTouchEnd)
    touchDragRef.current = null
  }, [])
  useLayoutEffect(() => handleTouchEnd, [handleTouchEnd, timelineWindowOwner])
  const pointerScrollInteractionRef = useRef(false)
  const continuousPagingIntentRef = useRef<'earlier' | 'later' | null>(null)
  const lastNativeScrollTopRef = useRef(0)
  const towardEndRef = useRef(false)
  const composerHeightRef = useRef<number | null>(null)
  const storedInitialViewportState = getStoredChatViewportState(viewportSessionId, historyMode)
  const initialViewportState = storedInitialViewportState || { kind: 'bottom' as const }
  // Interaction version at which a Session without a saved position may still take its
  // opening position once history loads; null after that decision.
  const openingViewportVersionRef = useRef<number | null>(storedInitialViewportState ? null : 0)
  // Opening position held until the user scrolls or the conversation moves on. Content
  // that grows while it is held (Markdown, fonts) keeps it instead of reading a position.
  const openingViewportHeldRef = useRef<{ version: number; state: ChatViewportState } | null>(null)
  const currentViewportStateRef = useRef<ChatViewportState>(initialViewportState)
  const pendingViewportRestoreRef = useRef<PendingViewportRestore | null>({
    kind: 'state',
    state: initialViewportState,
    interactionVersion: 0,
  })
  // The reader's place in the content. Every absolute scroll write replaces or clears it.
  const readingPlaceRef = useRef<ReadingPlace | null>(null)
  // The reader is scrolling: a touch or pointer is down, or input or its momentum moved the
  // timeline this recently.
  const readerScrollUntilRef = useRef(0)
  const pagesAheadRef = useRef(0)
  // A large relative write no scroll event has confirmed yet. Safari can first report the position
  // from before it once more while momentum runs; taken at face value, that is the edge of the
  // mounted rows and mounts more. The event at the new position ends the wait, and so does a key,
  // touch or pointer press; a report left out is looked at again if neither comes.
  const placedScrollRef = useRef<{ from: number; to: number; at: number } | null>(null)
  // Where the timeline was last put to hold the row being read.
  const writtenScrollTopRef = useRef<number | null>(null)
  const scrollTimelineBy = useCallback((container: HTMLElement, distance: number) => {
    const from = container.scrollTop
    // Unlike setting scrollTop, this keeps a smooth scroll going in Firefox.
    container.scrollBy(0, distance)
    const to = container.scrollTop
    if (to !== from) writtenScrollTopRef.current = to
    if (Math.abs(to - from) > container.clientHeight) {
      const at = performance.now()
      placedScrollRef.current = { from, to, at }
      // Images and open cards can grow during a fling even when paging waits.
      // Compare both possible landing positions at the velocity before the write:
      // a fast fling can take the reader back to the old position on its own.
      const touch = touchMotionRef.current
      const speed = touch.speed
      if (at < touch.until) requestAnimationFrame(() => requestAnimationFrame(() => {
        const elapsed = performance.now() - at
        if (touchMotionRef.current !== touch || writtenScrollTopRef.current !== to || shouldAutoScrollRef.current || elapsed >= READER_SCROLL_IDLE_MS) return
        const max = container.scrollHeight - container.clientHeight
        const error = (start: number) => Math.abs(container.scrollTop - Math.max(0, Math.min(max, start - speed * elapsed)))
        // Retry once only when the lost-write prediction is clearly closer.
        if (2 * error(from) >= error(to)) return
        container.scrollBy(0, to - from)
        writtenScrollTopRef.current = container.scrollTop
      }))
    }
    return to - from
  }, [])
  // Every other scroll write starts the place anew.
  const forgetReadingPlace = useCallback(() => { readingPlaceRef.current = null; placedScrollRef.current = null; writtenScrollTopRef.current = null }, [])
  const staleScrollTimerRef = useRef<number | null>(null)
  const handleScrollRef = useRef(() => {})
  useEffect(() => () => { if (staleScrollTimerRef.current !== null) window.clearTimeout(staleScrollTimerRef.current) }, [])
  const isScrollReportStale = useCallback((container: HTMLElement) => {
    const placed = placedScrollRef.current
    return !!placed && performance.now() - placed.at < STALE_SCROLL_MS
      && Math.abs(container.scrollTop - placed.from) < Math.abs(container.scrollTop - placed.to)
  }, [])
  const isReaderScrolling = useCallback(() => pointerScrollInteractionRef.current || touchDragRef.current !== null
    || performance.now() < readerScrollUntilRef.current, [])
  // A touch fling can continue from its old scrollTop even after the browser acknowledged
  // a large prepend. Fetch ahead, but keep the first mounted row until motion stops. A
  // stationary finger must not keep the reader at the edge indefinitely.
  const touchMotionRef = useRef({ until: 0, speed: 0, sampledAt: 0 })
  const touchPrependRef = useRef<{ frame: number; key?: string } | null>(null)
  const clearTouchPrepend = useCallback(() => {
    if (touchPrependRef.current) window.cancelAnimationFrame(touchPrependRef.current.frame)
    touchPrependRef.current = null
    if (touchMotionRef.current.until) touchMotionRef.current = { until: 0, speed: 0, sampledAt: 0 }
  }, [])
  useLayoutEffect(() => clearTouchPrepend, [clearTouchPrepend, timelineWindowOwner])
  useLayoutEffect(() => {
    // An old key may be reused after a rewrite. Recheck the edge at rest
    // instead of revealing a page from the previous projection.
    const hold = touchPrependRef.current
    if (hold?.key) {
      hold.key = undefined
      continuousPagingIntentRef.current ??= 'earlier'
    }
  }, [projection, sessionRecord?.historyVersion])


  const userInteractionVersionRef = useRef(0)
  const capturedInteractionVersionRef = useRef(0)
  const lastReadingLineRef = useRef<ReadingLine | null>(null)
  const pendingContentResizeRef = useRef<{ state: ChatViewportState | null; line: ReadingLine | null; interactionVersion: number } | null>(null)
  const resizeRestoreFrameRef = useRef<number | null>(null)
  const attachedRangeRef = useRef<{ scrollHeight: number; clientHeight: number } | null>(null)
  const cardHeightChangesRef = useRef(new Set<object>())
  // The one jump whose target isn't on screen yet. It owns the position until it lands or gives
  // up, another jump replaces it, or the reader scrolls. `jumpRevision` is the render it waits for.
  const jumpRef = useRef<PendingJump | null>(null)
  const jumpRevisionRef = useRef(0)
  const [jumpRevision, setJumpRevision] = useState(0)
  // A mounted question card waiting for the dock's resize before it is judged.
  const questionFrameRef = useRef<number | null>(null)
  const dropJump = useCallback(() => {
    jumpRef.current = null
    if (questionFrameRef.current !== null) window.cancelAnimationFrame(questionFrameRef.current)
    questionFrameRef.current = null
  }, [])
  const pendingScrollToTrueTopRef = useRef(false)
  const modelRequestGateRef = useRef(createLatestRequestGate())

  useEffect(() => {
    dropJump()
    pendingScrollToTrueTopRef.current = false
    return dropJump
  }, [dropJump, sessionId])

  useEffect(() => {
    setShowDebugInfo(false)
  }, [sessionId])

  useEffect(() => {
    let cancelled = false

    const fetchAsrStatus = async () => {
      try {
        const available = await loadPageOnce('webui:asr-status', async () => {
          const res = await fetch(`${API_BASE_PATH}/asr/status`)
          if (!res.ok) throw new Error(`Failed to load ASR status (${res.status})`)
          const data = await res.json()
          return Boolean(data?.configured && data?.available)
        })
        if (!cancelled) setAsrAvailable(available)
      } catch (e) {
        if (!cancelled) {
          setAsrAvailable(false)
        }
      }
    }

    if (!webUiIdentityMode && !isMember()) void fetchAsrStatus()
    else setAsrAvailable(false)
    return () => {
      cancelled = true
    }
  }, [webUiIdentityMode])

  const fetchModels = useCallback(async () => {
    if (webUiIdentityMode) return
    await runLatestModelOptionsRequest(modelRequestGateRef.current, () => loadPageOnce('webui:models', async () => {
      const res = await fetch(`${API_BASE_PATH}/models`)
      if (!res.ok) throw new Error(t('chat.error.loadModels', { status: res.status }))
      const data = await res.json()
      return data as ModelDefaults & { models: ModelOption[] }
    }), (state) => {
      if (state.catalog !== undefined) setModelCatalog(state.catalog)
      if (state.error !== undefined) {
        setModelError(state.error)
        if (state.error) console.error('Failed to fetch models:', state.error)
      }
      if (state.loading !== undefined) setModelsRefreshing(state.loading)
    })
  }, [webUiIdentityMode])

  useEffect(() => {
    const handleModelsChanged = () => { void fetchModels() }
    if (!webUiIdentityMode) {
      window.addEventListener(MODEL_OPTIONS_CHANGED_EVENT, handleModelsChanged)
      void fetchModels()
    }
    return () => {
      window.removeEventListener(MODEL_OPTIONS_CHANGED_EVENT, handleModelsChanged)
      modelRequestGateRef.current.invalidate()
    }
  }, [fetchModels, webUiIdentityMode])

  // Width bands follow the conversation column, which the Session panel narrows; the height is the whole Chat's.
  const measureLayout = useCallback(() => {
    const width = conversationRef.current?.getBoundingClientRect().width ?? 0
    const height = chatRootRef.current?.getBoundingClientRect().height ?? 0
    // Hidden panes keep their last layout until they have a measurable size.
    if (width <= 0 || height <= 0) return
    // Below 420 px the composer toolbar has no room for master's name beside the model.
    const next = { isMobile: width < 768, compactModelSelector: width <= 640, compactNodePicker: width < 420, compactComposer: height < 600 }
    if (next.isMobile === layoutRef.current.isMobile && next.compactModelSelector === layoutRef.current.compactModelSelector && next.compactNodePicker === layoutRef.current.compactNodePicker && next.compactComposer === layoutRef.current.compactComposer) return
    layoutRef.current = next
    setLayout(next)
  }, [])
  useLayoutEffect(() => {
    if (!chatRootRef.current || !conversationRef.current) return
    measureLayout()
    const observer = new ResizeObserver(measureLayout)
    observer.observe(chatRootRef.current)
    observer.observe(conversationRef.current)
    return () => observer.disconnect()
  }, [measureLayout])

  useLayoutEffect(() => {
    const root = chatRootRef.current
    const header = root?.querySelector<HTMLElement>('[data-mobile-chat-header]')
    if (!root || !mobileUi || !header) return
    const measure = () => root.style.setProperty('--chat-mobile-header-height', `${header.getBoundingClientRect().height}px`)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(header)
    return () => { observer.disconnect(); root.style.removeProperty('--chat-mobile-header-height') }
  }, [mobileUi])

  // A jump mounts from the target through the latest row, as the complete timeline did, and
  // never unmounts a row it already mounted. A restored saved anchor (`bounded`) mounts only
  // the rows around it.
  const showTimelineAround = useCallback((message: Message | undefined, bounded = false) => {
    if (!message) return
    const key = getMessageStableKey(message, 0)
    if (bounded) {
      setTimelineWindow({ key, before: TIMELINE_WINDOW_TARGET_BEFORE_ITEMS, after: TIMELINE_WINDOW_INITIAL_ITEMS })
      return
    }
    const loaded = currentHistoryRef.current.messages
    const targetIndex = loaded.indexOf(message)
    const firstKey = timelineWindowStateRef.current.firstKey
    const firstIndex = firstKey === null ? -1 : loaded.findIndex(candidate => getMessageStableKey(candidate, 0) === firstKey)
    setTimelineWindow(current => current.after === undefined && firstIndex >= 0 && targetIndex >= firstIndex
      ? current
      : { key, before: TIMELINE_WINDOW_TARGET_BEFORE_ITEMS })
  }, [])

  const extendTimelineWindow = useCallback((direction: 'earlier' | 'later') => {
    if (direction === 'earlier') setTimelineWindowPrepends(count => count + 1)
    setTimelineWindow(current => direction === 'earlier'
      ? { ...current, before: current.before + TIMELINE_WINDOW_STEP_ITEMS }
      : current.key === null || current.after === undefined ? current : { ...current, after: current.after + TIMELINE_WINDOW_STEP_ITEMS })
  }, [])

  // The mounted rows that fill the view and its 500px buffer above the end.
  const readTailRowCount = useCallback(() => {
    const container = messagesContainerRef.current
    const timeline = committedTimelineRef.current
    if (!container || !timeline || !continuousWindowAtLatestRef.current) return 0
    const top = timeline.getBoundingClientRect().bottom - container.clientHeight - HISTORY_PRELOAD_DISTANCE_PX
    const row = Array.from(timeline.querySelectorAll<HTMLElement>(`[data-chat-history-start-key], ${CHAT_MESSAGE_ANCHOR_SELECTOR}`)).find(element => element.getBoundingClientRect().bottom > top)
    const key = row?.getAttribute('data-chat-history-start-key') || row?.getAttribute('data-chat-message-anchor-key')
    const loaded = currentHistoryRef.current.messages
    const index = key ? loaded.findIndex(message => getMessageViewportAnchorKey(message) === key) : -1
    return index < 0 ? 0 : loaded.length - index
  }, [])

  const setBottomFollow = useCallback((following: boolean, pendingUserLeave = false) => {
    if (following && !shouldAutoScrollRef.current && historyMode === 'continuous') setContinuousTail({ sessionId: viewportSessionId, count: readTailRowCount() })
    shouldAutoScrollRef.current = following
    pendingUserLeaveBottomRef.current = pendingUserLeave
    setFollowingBottom(following)
    // Rejoining the bottom from a window that ends before the latest row mounts the newest
    // rows. Leaving it pins the first mounted item before later rows can arrive, so rows above
    // the reader are never removed under it. Each change happens once: a pinned window stays
    // pinned while following, so repeated follow toggles do not re-render.
    const firstKey = timelineWindowStateRef.current.firstKey
    setTimelineWindow(current => following
      ? current.after === undefined ? current : INITIAL_TIMELINE_WINDOW
      : current.key !== null || !firstKey ? current : { key: firstKey, before: 0 })
    if (following && historyMode === 'continuous') {
      // A following reader sees the live tail; a window kept while reading would leave later rows unmounted.
      setContinuousWindowKey(null)
      setContinuousProtectedRange(null)
    }
  }, [historyMode, readTailRowCount, viewportSessionId])

  const scrollToBottom = useCallback(() => {
    const container = messagesContainerRef.current
    if (container) {
      // Explicit bottom navigation and attached content updates use the same follow state.
      container.scrollTop = container.scrollHeight
      const state: ChatViewportState = { kind: 'bottom' }
      currentViewportStateRef.current = state
      forgetReadingPlace()
      setBottomFollow(true)
      storeChatViewportState(viewportSessionId, state, historyMode)
    }
  }, [setBottomFollow, viewportSessionId, historyMode])

  useEffect(() => () => {
    cardHeightChangesRef.current.clear()
  }, [sessionId])

  const handleComposerHeightChange = useCallback((height: number) => {
    const nextHeight = Math.max(0, Math.round(height))
    if (composerHeightRef.current === nextHeight) {
      return
    }
    composerHeightRef.current = nextHeight
    chatRootRef.current?.style.setProperty('--chat-composer-offset', `${nextHeight}px`)
  }, [])

  // Layout above a detached reader (rows, pages, images, a card) moves the timeline by as much
  // before it is painted. This is the only scroll write while the reader is scrolling: it is
  // relative, so it neither returns to an earlier position nor ends their momentum. The
  // browser's own scroll anchoring is off, because Safari before 27 has none.
  const keepReaderInPlace = useCallback(() => {
    const container = messagesContainerRef.current
    const place = readingPlaceRef.current
    // A write relative to a stale position would undo the last one; the next report settles it.
    if (!container || !place || isScrollReportStale(container)) return
    if (shouldAutoScrollRef.current) { readingPlaceRef.current = null; return }
    // An opening or closing card keeps its own row in place, not the text inside it.
    const change = readingPlaceChange(container, place, cardHeightChangesRef.current.size > 0)
    // A shorter disclosure can clamp scrollTop to the new bottom before
    // ResizeObserver runs. That part of the upward motion already happened.
    const clamped = change < 0 && container.scrollTop + container.clientHeight >= container.scrollHeight - 1
      ? Math.max(0, lastNativeScrollTopRef.current - container.scrollTop) : 0
    const remaining = clamped ? Math.min(0, change + clamped) : change
    if (space) {
      space.absorb(remaining)
      // readingPlaceChange took the new coordinates before the spacer moved.
      if (remaining) for (const item of place) item.y -= remaining
      if (clamped) lastNativeScrollTopRef.current = container.scrollTop
      return
    }
    const moved = remaining && scrollTimelineBy(container, remaining)
    if (!moved && !clamped) return
    lastNativeScrollTopRef.current += moved - clamped
    // Text above the reader inside a long row changes that row's offset.
    const state = currentViewportStateRef.current
    const row = state.kind === 'anchor' && committedTimelineRef.current?.querySelector(`[${CHAT_MESSAGE_ANCHOR_ATTRIBUTE}="${CSS.escape(state.messageKey)}"]`)
    if (state.kind === 'anchor' && row) currentViewportStateRef.current = { ...state, offsetPx: row.getBoundingClientRect().top - container.getBoundingClientRect().top }
  }, [isScrollReportStale, scrollTimelineBy, space])

  const readCurrentViewportState = useCallback((bottomThresholdPx?: number): ChatViewportState | null => {
    const container = messagesContainerRef.current
    const timeline = committedTimelineRef.current
    if (!container || !timeline) return null

    // Settle a change not painted yet before taking the new place, or it would go unnoticed.
    keepReaderInPlace()
    const containerRect = container.getBoundingClientRect()
    const anchors: MeasuredRow[] = Array.from(timeline.querySelectorAll<HTMLElement>(CHAT_MESSAGE_ANCHOR_SELECTOR)).map((element) => {
      const rect = element.getBoundingClientRect()
      return {
        element,
        messageKey: element.getAttribute('data-chat-message-anchor-key') || '',
        top: rect.top,
        bottom: rect.bottom,
      }
    }).filter((anchor) => anchor.messageKey)
    if (!isScrollReportStale(container)) readingPlaceRef.current = holdReadingPlace(container, anchors)

    return chooseChatViewportState({
      scrollTop: container.scrollTop,
      scrollHeight: container.scrollHeight,
      clientHeight: container.clientHeight,
      viewportTop: containerRect.top,
      viewportBottom: containerRect.bottom,
      anchors,
      ...(bottomThresholdPx === undefined ? {} : { bottomThresholdPx }),
    })
  }, [isScrollReportStale, keepReaderInPlace])

  readerSeq.current = () => getChatViewportAnchorSeq(readCurrentViewportState(-1) ?? currentViewportStateRef.current)

  const updateBottomFollowState = useCallback((userIntent: 'none' | 'leave' | 'toward-bottom' = 'none') => {
    const container = messagesContainerRef.current
    // A window that ends before the latest row has no bottom to rejoin; active history always
    // reaches it unless the render window ends earlier.
    // A position from before the last large write can lie past the end of the new rows; it isn't the bottom either.
    // Nor is a place the timeline was put to hold the row being read: rows that arrive above a short
    // timeline can leave it exactly at the end, without the reader having gone there.
    // Clamping or recycling a window at the end is not a request to follow.
    if (space && userIntent === 'none' && !shouldAutoScrollRef.current && (!towardEndRef.current || !isReaderScrolling() || !container || container.scrollTop <= lastNativeScrollTopRef.current)) {
      return { following: false, pendingUserLeave: pendingUserLeaveBottomRef.current }
    }
    const held = userIntent === 'none' && !shouldAutoScrollRef.current && container?.scrollTop === writtenScrollTopRef.current
    const distanceFromBottom = !continuousWindowAtLatestRef.current || held || container && isScrollReportStale(container) ? Number.POSITIVE_INFINITY : container
      ? container.scrollHeight - container.scrollTop - container.clientHeight
      : Number.POSITIVE_INFINITY
    const next = updateChatBottomFollow({
      following: shouldAutoScrollRef.current,
      pendingUserLeave: pendingUserLeaveBottomRef.current,
      distanceFromBottom,
      userIntent,
    })
    setBottomFollow(next.following, next.pendingUserLeave)
    return next
  }, [isReaderScrolling, isScrollReportStale, setBottomFollow, space])

  const captureCurrentViewportState = useCallback((): ChatViewportState | null => {
    const container = messagesContainerRef.current
    const intent = continuousPagingIntentRef.current
    if (container && capturedInteractionVersionRef.current !== userInteractionVersionRef.current && intent) {
      // A queued resize scroll can arrive after input but before its native movement.
      // It must not acknowledge that input or seed another correction from the old position.
      const moved = intent === 'earlier'
        ? container.scrollTop < lastNativeScrollTopRef.current
        : container.scrollTop > lastNativeScrollTopRef.current
      if (!moved) return null
    }
    // A jump still loading its message owns the position: the loading row must not re-attach
    // the reader to the bottom.
    if (jumpRef.current) return null
    // A pending restore owns the position until its rows and host layout are ready,
    // or user input cancels it.
    const pending = pendingViewportRestoreRef.current
    if (pending?.kind === 'state') return pending.state
    if (pendingContentResizeRef.current) return pendingContentResizeRef.current.state
    const opening = openingViewportHeldRef.current
    if (opening?.version === userInteractionVersionRef.current) return opening.state
    const followState = updateBottomFollowState()
    const bottomThresholdPx = followState.pendingUserLeave || space && !followState.following
      ? -1
      : followState.following
        // Passive reflow must not turn an active follow intent into an anchor.
        ? Number.POSITIVE_INFINITY
        : CHAT_BOTTOM_FOLLOW_REJOIN_THRESHOLD_PX
    const state = readCurrentViewportState(bottomThresholdPx)
    if (!state) return null

    currentViewportStateRef.current = state
    capturedInteractionVersionRef.current = userInteractionVersionRef.current
    storeChatViewportState(viewportSessionId, state, historyMode)
    return state
  }, [readCurrentViewportState, updateBottomFollowState, viewportSessionId, historyMode, space])

  const holdViewportForResize = useCallback(() => {
    if (isReaderScrolling()) return
    const interactionVersion = userInteractionVersionRef.current
    // Steps of one drag keep what the first of them held.
    if (pendingContentResizeRef.current?.interactionVersion === interactionVersion) return
    // Do not acknowledge detached user input before its native scroll captures position.
    const acknowledged = shouldAutoScrollRef.current || capturedInteractionVersionRef.current === interactionVersion
    const state = acknowledged ? captureCurrentViewportState() : null
    // A restore or jump still under way owns the position, not the text on screen meanwhile.
    const placed = state?.kind !== 'bottom' && !pendingViewportRestoreRef.current && !jumpRef.current
    const container = messagesContainerRef.current
    const content = messagesContentRef.current
    // Until the reader moves, every resize holds the same character. Taking the line's first one
    // anew each time would drift: once it wraps again, that is an earlier character.
    const last = lastReadingLineRef.current
    const line = !placed || !container || !content ? null
      : last && readingLineInPlace(container, last) ? last : findReadingLine(container, content)
    lastReadingLineRef.current = line
    if (state || line) pendingContentResizeRef.current = { state, line, interactionVersion }
  }, [captureCurrentViewportState, isReaderScrolling])
  const isContentLayoutReady = useContentBeforeResize(holdViewportForResize)

  // An attached reader stays on the latest row before the browser paints any growth,
  // whether React rendered it or a Composer, image or font resize did. Changed rows or a
  // changed scroll range pin; a render or scroll that moves no layout leaves the position
  // alone. Rows are checked as well because a sliding window can keep the range while
  // native scroll anchoring moves scrollTop. A restore still in progress owns the
  // position, and a pointer gesture may be starting a scrollbar drag.
  const keepAttachedBottom = useCallback((rowsChanged = false) => {
    const container = messagesContainerRef.current
    if (!container) return
    // Decide before reading geometry: the read lays out the document synchronously, and only
    // an attached reader whose position may be pinned needs it.
    if (!shouldAutoScrollRef.current || pendingViewportRestoreRef.current || pointerScrollInteractionRef.current || !isContentLayoutReady()) return
    const range = { scrollHeight: container.scrollHeight, clientHeight: container.clientHeight }
    const previous = attachedRangeRef.current
    attachedRangeRef.current = range
    if (!rowsChanged && previous?.scrollHeight === range.scrollHeight && previous.clientHeight === range.clientHeight) return
    if (range.scrollHeight - container.scrollTop - range.clientHeight > 0.5) container.scrollTop = range.scrollHeight
  }, [isContentLayoutReady])

  const applyViewportState = useCallback((state: ChatViewportState): boolean => {
    const container = messagesContainerRef.current
    if (!container || !isContentLayoutReady()) return false

    if (state.kind === 'bottom') {
      container.scrollTop = container.scrollHeight
      currentViewportStateRef.current = state
      forgetReadingPlace()
      setBottomFollow(true)
      storeChatViewportState(viewportSessionId, state, historyMode)
      return true
    }

    const timeline = committedTimelineRef.current
    if (!timeline) return false

    const anchor = Array.from(timeline.querySelectorAll<HTMLElement>(CHAT_MESSAGE_ANCHOR_SELECTOR))
      .find((element) => element.getAttribute('data-chat-message-anchor-key') === state.messageKey)
    if (!anchor) return false

    const currentOffset = anchor.getBoundingClientRect().top - container.getBoundingClientRect().top
    const adjustment = getChatViewportAnchorAdjustment(currentOffset, state.offsetPx)
    if (Math.abs(adjustment) >= 0.5) {
      if (space) container.scrollTop += adjustment // explicit saved-anchor restoration
      else scrollTimelineBy(container, adjustment)
    }
    currentViewportStateRef.current = state
    const { top, bottom } = anchor.getBoundingClientRect()
    readingPlaceRef.current = holdReadingPlace(container, [{ element: anchor, messageKey: state.messageKey, top, bottom }])
    setBottomFollow(false)
    storeChatViewportState(viewportSessionId, state, historyMode)
    return true
  }, [isContentLayoutReady, scrollTimelineBy, setBottomFollow, viewportSessionId, historyMode, space])

  // Puts the held position back in the commit that changed the conversation's width, and again in
  // the one that moves it to another width band, so no frame shows the text elsewhere. The resize
  // observer below releases the hold once the layout has settled.
  const restoreHeldViewport = useCallback(() => {
    const held = pendingContentResizeRef.current
    const container = messagesContainerRef.current
    if (!held || !container || held.interactionVersion !== userInteractionVersionRef.current) return
    if (!held.line || !isContentLayoutReady() || !restoreReadingLine(container, held.line)) {
      if (held.state) applyViewportState(held.state)
      return
    }
    // Later reflow restores by row, so the row's offset follows the text.
    const { state } = held
    const row = state?.kind === 'anchor' && committedTimelineRef.current?.querySelector(`[${CHAT_MESSAGE_ANCHOR_ATTRIBUTE}="${CSS.escape(state.messageKey)}"]`)
    if (!row) return
    forgetReadingPlace()
    readCurrentViewportState()
    held.state = { ...state, offsetPx: row.getBoundingClientRect().top - container.getBoundingClientRect().top }
    currentViewportStateRef.current = held.state
    storeChatViewportState(viewportSessionId, held.state, historyMode)
  }, [applyViewportState, historyMode, isContentLayoutReady, readCurrentViewportState, viewportSessionId])
  const settlePanelResize = useCallback(() => {
    measureLayout()
    restoreHeldViewport()
  }, [measureLayout, restoreHeldViewport])
  useLayoutEffect(() => { restoreHeldViewport() }, [layout, restoreHeldViewport])

  const extendTimelineForAnchor = useCallback((state: Extract<ChatViewportState, { kind: 'anchor' }>): boolean => {
    const container = messagesContainerRef.current
    const anchor = committedTimelineRef.current
      ? Array.from(committedTimelineRef.current.querySelectorAll<HTMLElement>(CHAT_MESSAGE_ANCHOR_SELECTOR)).find(element => element.getAttribute('data-chat-message-anchor-key') === state.messageKey)
      : null
    if (!container || !anchor) return false
    const offset = anchor.getBoundingClientRect().top - container.getBoundingClientRect().top
    const mounted = timelineWindowStateRef.current
    if (offset < state.offsetPx - 2 && container.scrollTop <= 0.5 && mounted.hiddenBefore) extendTimelineWindow('earlier')
    else if (offset > state.offsetPx + 2 && container.scrollHeight - container.scrollTop - container.clientHeight <= 0.5 && mounted.hiddenAfter) extendTimelineWindow('later')
    else return false
    return true
  }, [extendTimelineWindow])

  const applyViewportAnchorCandidates = useCallback((anchors: Array<{ messageKey: string; offsetPx: number }>): boolean => {
    for (const candidate of anchors) {
      const state: ChatViewportState = { kind: 'anchor', ...candidate }
      if (!applyViewportState(state)) continue
      const container = messagesContainerRef.current
      const timeline = committedTimelineRef.current
      const anchor = timeline
        ? Array.from(timeline.querySelectorAll<HTMLElement>(CHAT_MESSAGE_ANCHOR_SELECTOR))
          .find((element) => element.getAttribute('data-chat-message-anchor-key') === candidate.messageKey)
        : null
      if (!container || !anchor) continue
      const restoredOffset = anchor.getBoundingClientRect().top - container.getBoundingClientRect().top
      if (Math.abs(restoredOffset - candidate.offsetPx) <= 2) return true
    }
    return false
  }, [applyViewportState])

  const markUserViewportInteraction = useCallback(() => {
    continuousPagingIntentRef.current = null
    pendingContentResizeRef.current = null
    userInteractionVersionRef.current += 1
    pendingViewportRestoreRef.current = null
  }, [])

  // Reader scrolling also drops a jump still loading its message, with the page it asked for.
  const markReaderScroll = useCallback(() => {
    dropJump()
    if (!isReaderScrolling()) pagesAheadRef.current = 0
    readerScrollUntilRef.current = performance.now() + READER_SCROLL_IDLE_MS
    markUserViewportInteraction()
  }, [dropJump, isReaderScrolling, markUserViewportInteraction])

  const handleBottomNavigation = useCallback(() => {
    // The reader may leave the end again before the latest page is here.
    clearTouchPrepend()
    if (historyMode === 'continuous' && archivePage.hasLater) void loadArchivePage('latest', () => historyFollowing.current ? null : false)
    if (historyMode === 'continuous') {
      setContinuousProtectedRange(null)
      setContinuousWindowKey(null)
    }
    markReaderScroll()
    pendingScrollToTrueTopRef.current = false
    capturedInteractionVersionRef.current = userInteractionVersionRef.current
    scrollToBottom()
  }, [archivePage.hasLater, clearTouchPrepend, historyFollowing, historyMode, loadArchivePage, markReaderScroll, scrollToBottom])

  // `/session new` and other commands that attach the conversation to a Session open it.
  const sendFromComposer = useCallback(async (input: Parameters<typeof handleSend>[0]) => {
    if (conversation && !isKnownCommand(input.text.trim()) && (archivePage.hasLater || !shouldAutoScrollRef.current)) handleBottomNavigation()
    const result = await handleSend(input)
    if (result.accepted && result.openSessionId) {
      if (onOpenCommandSession) onOpenCommandSession(result.openSessionId, result.openParentSessionId ?? null, result.openAgentId ?? null)
      else onOpenSession?.(result.openSessionId)
    }
    return result
  }, [archivePage.hasLater, conversation, handleBottomNavigation, handleSend, onOpenCommandSession, onOpenSession])

  const leaveBottomFollow = useCallback(() => {
    towardEndRef.current = false
    if (historyMode === 'continuous' && continuousWindowKey === null && messages.length) {
      const key = getMessageStableKey(messages[Math.max(0, messages.length - tailRowCount)], 0)
      setContinuousWindowKey(key)
      if (tailRowCount > historyWindowSize) setContinuousWindowHold({ sessionId: viewportSessionId, key, count: tailRowCount })
    }
    markUserViewportInteraction()
    updateBottomFollowState('leave')
    if (!readingPlaceRef.current) readCurrentViewportState()
  }, [continuousWindowKey, historyMode, messages, markUserViewportInteraction, readCurrentViewportState, tailRowCount, updateBottomFollowState, viewportSessionId])

  const prepareCardHeight = useCallback(() => {
    const token = {}
    cardHeightChangesRef.current.add(token)
    return () => { cardHeightChangesRef.current.delete(token) }
  }, [])

  const beginCardHeight = useCallback((card: HTMLElement, startHeight: number, targetHeight: number) => {
    const container = messagesContainerRef.current
    if (!container) return
    if (shouldAutoScrollRef.current && targetHeight > startHeight) {
      const bottomAlignmentDelta = Math.max(0, container.scrollHeight - container.clientHeight - container.scrollTop)
      if (card.getBoundingClientRect().top - bottomAlignmentDelta < container.getBoundingClientRect().top) leaveBottomFollow()
    }
    captureCurrentViewportState()
  }, [captureCurrentViewportState, leaveBottomFollow])

  const conversationView = useCallback(() => {
    const container = messagesContainerRef.current
    if (!container) return null
    const { top, bottom } = container.getBoundingClientRect()
    return { top, bottom: bottom - (parseFloat(chatRootRef.current?.style.getPropertyValue('--chat-composer-offset') || '') || 0), scrolls: userInteractionVersionRef.current }
  }, [])
  const moveCardView = useCallback((distance: number) => {
    const container = messagesContainerRef.current
    // At the bottom, a shorter output leaves the reader there.
    if (!container || shouldAutoScrollRef.current && distance <= 0) return
    forgetReadingPlace()
    if (shouldAutoScrollRef.current) leaveBottomFollow()
    if (space) space.absorb(distance)
    else scrollTimelineBy(container, distance)
    forgetReadingPlace()
    captureCurrentViewportState()
  }, [captureCurrentViewportState, forgetReadingPlace, leaveBottomFollow, scrollTimelineBy, space])
  const settleCardResize = useCallback(() => { restoreHeldViewport(); keepReaderInPlace() }, [keepReaderInPlace, restoreHeldViewport])
  const [outputRevision, setOutputRevision] = useState(0)
  const outputChanged = useCallback(() => setOutputRevision(revision => revision + 1), [])

  const cardHeightContext = useMemo(() => ({
    before: prepareCardHeight, begin: beginCardHeight, settleDetails: keepReaderInPlace, view: conversationView, settleResize: settleCardResize, moveView: moveCardView, outputChanged,
  }), [prepareCardHeight, beginCardHeight, keepReaderInPlace, conversationView, settleCardResize, moveCardView, outputChanged])

  const scrollToTop = useCallback(() => {
    clearTouchPrepend()
    const container = messagesContainerRef.current
    if (container) {
      markReaderScroll()
      setBottomFollow(false)
      setTimelineWindow({ key: TIMELINE_WINDOW_START, before: 0, after: TIMELINE_WINDOW_INITIAL_ITEMS })
      if (historyMode === 'active' && !showFullTimeline && messages.length > DEFAULT_VISIBLE_TIMELINE_MESSAGES) {
        pendingScrollToTrueTopRef.current = true
        setShowFullTimeline(true)
        return
      }
      if (historyMode === 'continuous' && messages.length) {
        continuousPagingIntentRef.current = null
        towardEndRef.current = false
        pendingScrollToTrueTopRef.current = !!(continuousWindowRangeRef.current.start || timelineWindowStateRef.current.hiddenBefore)
        setContinuousWindowHold(null)
        setContinuousProtectedRange(null)
        setContinuousWindowKey(getMessageStableKey(messages[0], 0))
      }
      if (pendingScrollToTrueTopRef.current) return
      container.scrollTop = space?.top ?? 0
      forgetReadingPlace()
    }
  }, [clearTouchPrepend, historyMode, markReaderScroll, messages, setBottomFollow, showFullTimeline, space])

  // Brings a loaded message into the range of history the timeline shows.
  const showHistoryAround = (index: number) => {
    if (historyMode === 'continuous') {
      setContinuousProtectedRange(null)
      setContinuousWindowKey(getMessageStableKey(messages[Math.max(0, index - 20)], 0))
    } else if (!showFullTimeline && index < messages.length - DEFAULT_VISIBLE_TIMELINE_MESSAGES) setShowFullTimeline(true)
  }

  // A pending navigation waits for its display page before judging the target.
  const historySettled = historyMode !== 'continuous' || continuousHistoryReady || earlierHistoryError
  // Scrolls to a mounted target and highlights it; false while it isn't mounted. `waited`: rows
  // were rendered for this jump since it started.
  const landJump = (jump: ChatJump, waited: boolean): boolean => {
    const container = messagesContainerRef.current
    const timeline = committedTimelineRef.current
    if (!container || !timeline) return false
    // Rows around an unloaded message stand for it only once the loaded rows are settled: until
    // then it may still join them.
    if (jump.seq !== undefined && (jump.exact || !historySettled) && !messages.some(message => message.__meta?.seq === jump.seq || message.conversation?.targetSeq === jump.seq)) return false
    const reached = waited && !timelineWindowStateRef.current.hiddenAfter && timelineMessages.some(message => message.__meta?.seq === jump.seq || message.conversation?.targetSeq === jump.seq)
    const target = jump.find(timeline, reached)
    if (!target) return false
    const rect = target.getBoundingClientRect()
    const viewport = container.getBoundingClientRect()
    if (typeof jump.place === 'number') container.scrollTop += rect.top - viewport.top + rect.height * jump.place
    else {
      let inset = jump.place === 'context' ? Math.min(96, container.clientHeight * 0.25)
        // Below an overlaying header.
        : Math.max(8, parseFloat(getComputedStyle(container).scrollPaddingTop) || 0)
      // On phones the Find bar floats over the timeline.
      const bar = chatRootRef.current?.querySelector('[data-chat-search]')?.getBoundingClientRect()
      if (bar && bar.bottom > viewport.top) inset = Math.max(inset, bar.bottom + 12 - viewport.top)
      container.scrollTop += rect.top - viewport.top - inset
    }
    if (jump.flash && target instanceof HTMLElement) flashExecLink(target)
    if (waited && jump.seq !== undefined && historyMode === 'continuous') {
      // Pages may have loaded meanwhile: the row reached is the reading position from here on, in
      // place of the follow state and corrections from before, so later layout and loads keep it.
      pendingContentResizeRef.current = null
      pendingViewportRestoreRef.current = null
      setBottomFollow(false, true)
    }
    forgetReadingPlace()
    // Dragging the overview lands on every move; the scroll event it causes captures the position.
    if (waited || typeof jump.place !== 'number') captureCurrentViewportState()
    return true
  }

  const wakeJump = (jump: PendingJump) => {
    jump.revision = ++jumpRevisionRef.current
    setJumpRevision(jump.revision)
  }
  const mountJump = (jump: PendingJump, index: number) => {
    jump.mounted = true
    if (jump.rows === 'all') setTimelineWindow({ key: TIMELINE_WINDOW_START, before: 0 })
    else showTimelineAround(messages[index])
    if (jump.rows === 'all' && historyMode === 'active') setShowFullTimeline(true)
    else if (jump.rows !== 'timeline' && index >= 0) showHistoryAround(index)
    wakeJump(jump)
  }

  // Every way to a message or row starts here; the layout effect below carries on when the target
  // has to mount or load first. The ref keeps `jump` stable and its view of the history current.
  const startJumpRef = useRef<(target: ChatJump) => void>(() => {})
  startJumpRef.current = target => {
    clearTouchPrepend()
    dropJump()
    const index = target.index ?? (target.seq === undefined ? -1 : messages.findIndex(message => message.__meta?.seq === target.seq || message.conversation?.targetSeq === target.seq))
    if (index < 0 && target.rows !== 'all' && !(historyMode === 'continuous' && target.seq !== undefined)) { target.settle?.(false); return }
    leaveBottomFollow()
    if (target.direct && landJump(target, false)) { target.settle?.(true); return }
    const pending: PendingJump = { ...target, revision: 0, mounted: false }
    jumpRef.current = pending
    // A message already on screen is reached without moving the loaded range around it.
    if (target.seq !== undefined) wakeJump(pending)
    else mountJump(pending, index)
  }
  const jump = useCallback((target: ChatJump) => startJumpRef.current(target), [])

  // The overview spans the whole loaded history: navigating it mounts every row, as the
  // complete timeline did, so its measured thumb maps onto real geometry.
  const handleContextScrollbarNavigate = useCallback((anchorKey: string, fraction: number) => jump({
    index: messages.findIndex(message => getMessageViewportAnchorKey(message) === anchorKey), rows: 'all', direct: true,
    place: Math.max(0, Math.min(1, fraction)),
    find: timeline => timeline.querySelector(`[${CONTEXT_SCROLLBAR_ANCHOR_ATTRIBUTE}="${CSS.escape(anchorKey)}"]`),
  }), [jump, messages])

  const turnLoadTimerRef = useRef<number | null>(null)
  useEffect(() => () => { if (turnLoadTimerRef.current !== null) window.clearTimeout(turnLoadTimerRef.current) }, [])
  const handleTurnNavigate = useCallback((seq: number) => jump({
    seq, direct: true, find: (timeline, reached) => findMessageRow(timeline, seq, reached),
  }), [jump])

  const readProtectedHistoryRange = useCallback((): ProtectedHistoryRange | null => {
    const container = messagesContainerRef.current
    const timeline = committedTimelineRef.current
    if (!container || !timeline) return null
    const viewport = container.getBoundingClientRect()
    const keys = new Set<string>()
    for (const element of timeline.querySelectorAll<HTMLElement>(`[data-chat-history-start-key], ${CHAT_MESSAGE_ANCHOR_SELECTOR}`)) {
      const rect = element.getBoundingClientRect()
      if (rect.bottom <= viewport.top - HISTORY_PRELOAD_DISTANCE_PX || rect.top >= viewport.bottom + HISTORY_PRELOAD_DISTANCE_PX) continue
      const startKey = element.getAttribute('data-chat-history-start-key') || element.getAttribute('data-chat-message-anchor-key')
      const endKey = element.getAttribute('data-chat-history-end-key')
      if (startKey) keys.add(startKey)
      if (endKey) keys.add(endKey)
    }
    const protectedKeys = currentHistoryRef.current.messages.map(getMessageViewportAnchorKey).filter((key): key is string => key !== null && keys.has(key))
    const first = protectedKeys[0]
    const last = protectedKeys.at(-1)
    return first && last ? { startKey: first, endKey: last } : null
  }, [])

  // Live suffixes can trim the same cache as a page. Keep the contiguous
  // source interval under the reader and within the preload buffer.
  pendingPrepend.current = () => {
    if (!space || shouldAutoScrollRef.current) return null
    const range = readProtectedHistoryRange()
    if (!range) return null
    const rows = currentHistoryRef.current.messages
    const start = rows.find(message => getMessageViewportAnchorKey(message) === range.startKey)?.conversation?.seq
    const end = rows.find(message => getMessageViewportAnchorKey(message) === range.endKey)?.conversation?.lastSeq
    return start && end ? { start, end } : null
  }

  const captureHistoryCommit = useCallback(() => {
    if (shouldAutoScrollRef.current || pendingViewportRestoreRef.current || pendingScrollToTrueTopRef.current || jumpRef.current) return
    const container = messagesContainerRef.current
    const timeline = committedTimelineRef.current
    // While the position is stale, the place held before it carries over the commit.
    if (!container || isScrollReportStale(container) || !timeline || !timeline.querySelector('[data-search-row], [data-chat-message-anchor-key]')) return
    // A draft's text and work share DOM identities across the commit, even
    // though their archive anchors are assigned or move to the leading activity.
    const viewport = container.getBoundingClientRect()
    const reply = Array.from(timeline.querySelectorAll<HTMLElement>('[data-conversation-body], [data-live-activity]')).find(element => {
      const rect = element.getBoundingClientRect()
      return rect.bottom > viewport.top && (rect.top <= viewport.top || element.hasAttribute('data-live-activity') && rect.top < viewport.bottom)
    })
    if (space) {
      readCurrentViewportState(-1)
      if (reply) {
        const y = reply.getBoundingClientRect().top - viewport.top + container.scrollTop
        readingPlaceRef.current = [{ element: reply, y, row: true }, ...readingPlaceRef.current ?? []]
      }
      space.hold()
      return
    }
    keepReaderInPlace()
    const resizing = pendingContentResizeRef.current
    const resizeAnchor = resizing?.interactionVersion === userInteractionVersionRef.current && resizing.state?.kind === 'anchor' ? resizing.state : null
    pendingContentResizeRef.current = null
    const anchors = Array.from(timeline.querySelectorAll<HTMLElement>(CHAT_MESSAGE_ANCHOR_SELECTOR)).map((element, index) => {
      const rect = element.getBoundingClientRect()
      return { messageKey: element.getAttribute('data-chat-message-anchor-key') || '', offsetPx: rect.top - viewport.top,
        distance: Math.max(viewport.top - rect.bottom, rect.top - viewport.bottom, 0), index }
    }).filter(anchor => anchor.messageKey).sort((a, b) => a.distance - b.distance || a.index - b.index)
    const protectedRange = readProtectedHistoryRange()
    if (resizeAnchor) anchors.unshift({ messageKey: resizeAnchor.messageKey, offsetPx: resizeAnchor.offsetPx, distance: -1, index: -1 })
    const current = resizeAnchor || readCurrentViewportState(-1)
    if (current?.kind === 'anchor') currentViewportStateRef.current = current
    pendingViewportRestoreRef.current = { kind: 'prepend', protectedRange,
      reply: reply && { element: reply, offset: reply.getBoundingClientRect().top - viewport.top }, anchors: anchors.slice(0, 8).map(({ messageKey, offsetPx }) => ({ messageKey, offsetPx })),
      scrollTop: container.scrollTop, scrollHeight: container.scrollHeight, interactionVersion: userInteractionVersionRef.current }
  }, [isScrollReportStale, keepReaderInPlace, readCurrentViewportState, readProtectedHistoryRange, space])

  // Returns the messages in view, which the page about to load must leave in place.
  const showContinuousWindow = useCallback((key: string): ReaderRange | null => {
    const protectedRange = readProtectedHistoryRange()
    continuousPagingIntentRef.current = null
    setContinuousProtectedRange(protectedRange)
    setContinuousWindowKey(key)
    // A page moved into the reading window mounts whole, as the reader asked for it,
    // from the window start or the protected reading range, whichever is earlier.
    const loaded = currentHistoryRef.current.messages
    const keyIndex = loaded.findIndex(message => getMessageStableKey(message, 0) === key)
    const protectedIndex = protectedRange ? loaded.findIndex(message => getMessageViewportAnchorKey(message) === protectedRange.startKey) : -1
    setTimelineWindow({ key: protectedIndex >= 0 && keyIndex >= 0 && protectedIndex < keyIndex ? getMessageStableKey(loaded[protectedIndex], 0) : key, before: 0 })
    const start = loaded[protectedIndex]?.__meta?.seq
    const end = protectedRange && loaded.find(message => getMessageViewportAnchorKey(message) === protectedRange.endKey)?.__meta?.seq
    return start && end ? { start, end } : null
  }, [readProtectedHistoryRange])

  // A fetched page has a key. For a local expansion, recheck the buffer at the
  // actual resting position. Frame callbacks also wait while the tab is hidden.
  const deferTouchPrepend = useCallback((key?: string) => {
    if (space) return false
    const pending = touchPrependRef.current
    if (pending) {
      if (key) pending.key = key
      return true
    }
    const motion = touchMotionRef.current
    if (!motion.until || touchDragRef.current === null && performance.now() >= motion.until && (messagesContainerRef.current?.scrollTop ?? 0) >= 0) return false
    let checked = 0
    let edgeSince = 0
    const settle = () => {
      // A blocked frame says nothing about motion: a queued native scroll can
      // arrive with it. Give that scroll one frame to renew an overdue hold.
      const { until } = touchMotionRef.current
      const now = performance.now()
      const top = messagesContainerRef.current?.scrollTop ?? 0
      const down = touchDragRef.current !== null
      // A bounce repeatedly crosses zero. Prefer its next non-negative frame,
      // but bound the wait even if successive swipes keep the spring moving.
      edgeSince = top <= 1 ? edgeSince || now : 0
      const atEdge = edgeSince && (down ? now >= until && now - edgeSince >= 1000
        : now - edgeSince >= (top < 0 ? 500 : READER_SCROLL_IDLE_MS))
      if (!atEdge && (down || top < 0 || now < until || now - until > READER_SCROLL_IDLE_MS / 3 && checked !== until)) {
        if (now >= until) checked = until
        hold.frame = requestAnimationFrame(settle)
        return
      }
      touchPrependRef.current = null
      if (jumpRef.current || shouldAutoScrollRef.current) return
      if (hold.key && currentHistoryRef.current.messages.some(message => getMessageStableKey(message, 0) === hold.key)) showContinuousWindow(hold.key)
      else {
        // A rewrite may have dropped the fetched page. Recheck the edge just as
        // for a local expansion, without starting the same hold again.
        touchMotionRef.current.until = 0
        handleScrollRef.current()
      }
    }
    const hold = { key, frame: requestAnimationFrame(settle) }
    touchPrependRef.current = hold
    return true
  }, [showContinuousWindow, space])

  const loadEarlierArchivePage = useCallback(() => {
    // Scroll events before the loading state renders must not mount another piece.
    archiveLoadingRef.current = currentHistoryRef.current.mode === 'continuous'
    const followed = historyFollowing.current
    return loadArchivePage('earlier', rows => {
      // Back at the end meanwhile, the reader no longer wants a page that would push it out.
      if (historyFollowing.current) return followed ? { start: 0, end: Infinity } : false
      if (currentHistoryRef.current.mode === 'continuous' && rows.length && !shouldAutoScrollRef.current) {
        const key = getMessageStableKey(rows[0], 0)
        // The detached window is pinned by key. Keep it in the cache across this one
        // prepend until we can move it and measure the reader in the same commit.
        if (deferTouchPrepend(key)) return pendingPrepend.current()
        return showContinuousWindow(key)
      }
    })
  }, [deferTouchPrepend, historyFollowing, loadArchivePage, showContinuousWindow])

  // Rows leaving above a moving reader need a large scroll write, and Safari can return to the old
  // position after it: that lies past the new end, so its bounce runs from there. While the reader
  // scrolls, newer rows only join below; the rows above leave once the reader is still.
  const holdContinuousWindow = useCallback((added: number): ReaderRange | null => {
    const { start, count } = continuousWindowRangeRef.current
    const loaded = currentHistoryRef.current.messages
    const first = loaded[start]
    const key = getMessageStableKey(first, 0)
    continuousPagingIntentRef.current = null
    setContinuousProtectedRange(null)
    setContinuousWindowKey(key)
    setContinuousWindowHold({ sessionId: viewportSessionId, key, count: count + added })
    return first.__meta?.seq ? { start: first.__meta.seq, end: Infinity } : null
  }, [viewportSessionId])
  useEffect(() => {
    // Another view has its own window; these rows leave after returning to this one.
    if (!heldRowCount || historyMode !== 'continuous') return
    let timer = 0
    const wait = () => {
      const due = performance.now() + READER_SCROLL_IDLE_MS
      timer = window.setTimeout(() => {
        // Mounting a page can block for longer than the idle time. A late timer runs before the
        // scroll input that waited with it, so it says nothing about the reader.
        const late = performance.now() - due > READER_SCROLL_IDLE_MS / 3
        if (late || isReaderScrolling() || jumpRef.current || archiveLoadingRef.current || pendingViewportRestoreRef.current?.kind === 'state') { wait(); return }
        const { start, count } = continuousWindowRangeRef.current
        setContinuousWindowHold(null)
        showContinuousWindow(getMessageStableKey(currentHistoryRef.current.messages[Math.max(start, start + count - historyWindowSize)], 0))
      }, READER_SCROLL_IDLE_MS)
    }
    wait()
    return () => window.clearTimeout(timer)
  }, [heldRowCount, historyMode, isReaderScrolling, showContinuousWindow])

  // `scrolling`: asked for by the reader scrolling down, not by a button, whose press also counts as reader input.
  const showNewerHistory = useCallback((scrolling = false) => {
    const { start, count } = continuousWindowRangeRef.current
    const loaded = currentHistoryRef.current.messages
    const end = start + count
    // Keep one page of overlap for the reader. Advance within loaded rows before asking
    // for another page; its insertion may evict the previous window's starting key.
    const first = loaded[Math.max(start, end - historyPageSize)]
    if (end < loaded.length) {
      if (!space && scrolling && isReaderScrolling()) holdContinuousWindow(historyPageSize)
      else showContinuousWindow(getMessageStableKey(first, 0))
    } else void loadArchivePage('later', rows => {
      if (!space && rows.length && count && scrolling && isReaderScrolling()) return holdContinuousWindow(rows.length)
      if (rows.length) return showContinuousWindow(getMessageStableKey(first ?? rows[0], 0))
    })
  }, [historyPageSize, holdContinuousWindow, isReaderScrolling, loadArchivePage, showContinuousWindow, space])

  const checkSpace = useCallback(() => {
    const container = messagesContainerRef.current
    if (!space || !container || shouldAutoScrollRef.current && !space.needsFirstReserve || jumpRef.current || pendingViewportRestoreRef.current) return
    space.check(container, isReaderScrolling, () => {
      towardEndRef.current = false
      lastNativeScrollTopRef.current = container.scrollTop
      readingPlaceRef.current = null
      captureCurrentViewportState()
    })
  }, [space, isReaderScrolling, captureCurrentViewportState])

  useEffect(() => {
    const handleScroll = () => {
      const container = messagesContainerRef.current
      if (!container) return
      if (staleScrollTimerRef.current !== null) window.clearTimeout(staleScrollTimerRef.current)
      staleScrollTimerRef.current = null
      if (isScrollReportStale(container)) {
        staleScrollTimerRef.current = window.setTimeout(() => {
          placedScrollRef.current = null
          handleScrollRef.current()
        }, placedScrollRef.current!.at + STALE_SCROLL_MS - performance.now())
        return
      }
      placedScrollRef.current = null

      keepReaderInPlace()
      const scrollTop = container.scrollTop
      const touch = touchMotionRef.current
      // After a long task, momentum is still touch input even if the previous
      // deadline passed while the main thread was blocked. Exclude our own write.
      if (touch.until && scrollTop !== lastNativeScrollTopRef.current && scrollTop !== writtenScrollTopRef.current) {
        const now = performance.now()
        const elapsed = Math.max(16, now - touch.sampledAt)
        touch.sampledAt = now
        touch.speed = (lastNativeScrollTopRef.current - scrollTop) / elapsed
        touch.until = now + READER_SCROLL_IDLE_MS
        readerScrollUntilRef.current = touch.until
      }
      if (isReaderScrolling() && scrollTop !== lastNativeScrollTopRef.current) {
        // Momentum sends no input. Positions held before it are where the reader no longer is.
        readerScrollUntilRef.current = performance.now() + READER_SCROLL_IDLE_MS
        pendingContentResizeRef.current = null
        if (pendingViewportRestoreRef.current?.kind === 'prepend') pendingViewportRestoreRef.current = null
      }
      const scrollHeight = container.scrollHeight
      const clientHeight = container.clientHeight
      const before = scrollTop - (space?.top ?? 0)
      const distanceFromBottom = scrollHeight - scrollTop - clientHeight - (space?.after() ?? 0)
      const pagingIntent = continuousPagingIntentRef.current || (pointerScrollInteractionRef.current
        ? scrollTop < lastNativeScrollTopRef.current ? 'earlier' : scrollTop > lastNativeScrollTopRef.current ? 'later' : null
        : null)

      if (pointerScrollInteractionRef.current && distanceFromBottom > CHAT_BOTTOM_FOLLOW_REJOIN_THRESHOLD_PX) {
        leaveBottomFollow()
      }

      setShowScrollTopButton(before > 200)
      if (mobileUi && scrollTop < lastNativeScrollTopRef.current && isReaderScrolling()) {
        setHeadingUp(true)
        window.clearTimeout(headingUpTimerRef.current)
        headingUpTimerRef.current = window.setTimeout(() => setHeadingUp(false), 2000)
      }
      if (pointerScrollInteractionRef.current) towardEndRef.current = scrollTop > lastNativeScrollTopRef.current
      captureCurrentViewportState()
      lastNativeScrollTopRef.current = scrollTop
      checkSpace()

      const { start: windowStart, count: windowCount } = continuousWindowRangeRef.current
      const mounted = timelineWindowStateRef.current
      const edgeDistance = pagingIntent === 'earlier' ? before : distanceFromBottom
      // During a fast upward swipe allow another idle interval of travel, up to twice
      // the usual lead. Only one fetched page waits for a pause.
      const lead = historyPagingDistance(container)
      const extra = pagingIntent === 'earlier' && performance.now() < touch.until ? Math.min(lead, Math.max(0, touch.speed) * READER_SCROLL_IDLE_MS) : 0
      if (pagingIntent && edgeDistance >= lead + extra) pagesAheadRef.current = 0
      const pagingDistance = pagesAheadRef.current < HISTORY_PAGES_AHEAD ? lead + extra : HISTORY_PRELOAD_DISTANCE_PX
      if (touchPrependRef.current?.key) {
        if (pagingIntent !== 'later') return
        touchPrependRef.current.key = undefined
      }
      const earlierContinuous = historyMode === 'continuous' && pagingIntent === 'earlier' && before < pagingDistance && !archivePage.loading && !archivePage.error
        && (windowStart > 0 ? !mounted.hiddenBefore : archivePage.hasEarlier)
      const laterContinuous = historyMode === 'continuous' && pagingIntent === 'later' && distanceFromBottom < pagingDistance && !mounted.hiddenAfter
        && (windowStart + windowCount < messages.length || archivePage.hasLater && !archivePage.loading && !archivePage.error)

      // Loaded items outside the mounted window are mounted before the window moves. An
      // earlier Archive page is still requested in the same buffer; it mounts whole on arrival.
      const mountEarlier = mounted.hiddenBefore > 0 && before < HISTORY_PRELOAD_DISTANCE_PX && !archiveLoadingRef.current
      if ((mountEarlier || mounted.hiddenAfter > 0 && distanceFromBottom < HISTORY_PRELOAD_DISTANCE_PX) && !(earlierContinuous && windowStart === 0)) {
        if (mountEarlier && deferTouchPrepend()) return
        extendTimelineWindow(mountEarlier ? 'earlier' : 'later')
        return
      }
      if (earlierContinuous || laterContinuous || (historyMode === 'active' && !showFullTimeline && messages.length > DEFAULT_VISIBLE_TIMELINE_MESSAGES && scrollTop < HISTORY_PRELOAD_DISTANCE_PX)) {
        // This reading navigation supersedes an older host-resize correction.
        pendingContentResizeRef.current = null
        setBottomFollow(false)
        if (earlierContinuous || laterContinuous) {
          continuousPagingIntentRef.current = null
          if (edgeDistance >= HISTORY_PRELOAD_DISTANCE_PX) pagesAheadRef.current += 1
        }
        if (earlierContinuous) {
          if (windowStart > 0) {
            const key = getMessageStableKey(messages[Math.max(0, windowStart - historyPageSize)], 0)
            if (!deferTouchPrepend(key)) showContinuousWindow(key)
          } else {
            void loadEarlierArchivePage()
          }
        } else if (laterContinuous) {
          showNewerHistory(true)
        } else {
          if (deferTouchPrepend()) return
          // Active context is local: retain its existing native-event geometry priority.
          captureHistoryCommit()
          setShowFullTimeline(true)
          // The revealed rows above mount with the expansion, as one prepend, so the reading
          // row keeps an offset that needs rows above it.
          extendTimelineWindow('earlier')
        }
      }
    }
    handleScrollRef.current = handleScroll

    const container = messagesContainerRef.current
    if (container) {
      const isAwayFromBottom = () => container.scrollHeight - container.scrollTop - container.clientHeight > CHAT_BOTTOM_FOLLOW_REJOIN_THRESHOLD_PX
      // Scrolling down at the bottom moves nothing, so no scroll event says that the reader is there.
      const rejoinBottom = () => {
        updateBottomFollowState('toward-bottom')
        captureCurrentViewportState()
      }
      const handleWheel = (event: WheelEvent) => {
        if (event.deltaY) {
          clearTouchPrepend()
          markReaderScroll()
        }
        const readingAwayFromBottom = isAwayFromBottom()
        // Reading navigation away from the actual tail outranks pending reflow.
        if (event.deltaY < 0 || (event.deltaY > 0 && readingAwayFromBottom)) {
          leaveBottomFollow()
        } else {
          markUserViewportInteraction()
          if (event.deltaY > 0) {
            // A new downward gesture can finish a tiny leave inside bottom tolerance.
            rejoinBottom()
          }
        }
        if (event.deltaY) {
          towardEndRef.current = event.deltaY > 0
          continuousPagingIntentRef.current = event.deltaY < 0 ? 'earlier' : 'later'
        }
        // Recheck both paging edges even when native scrolling is clamped.
        if (historyMode === 'continuous' && (event.deltaY < 0 && container.scrollTop - (space?.top ?? 0) < historyPagingDistance(container)
          || event.deltaY > 0 && container.scrollHeight - container.scrollTop - container.clientHeight - (space?.after() ?? 0) < historyPagingDistance(container))) handleScroll()
      }
      const handleTouchStart = (event: TouchEvent) => {
        placedScrollRef.current = null
        const now = performance.now()
        touchMotionRef.current = { until: now + READER_SCROLL_IDLE_MS, speed: 0, sampledAt: now }
        markReaderScroll()
        const y = event.touches[0]?.clientY
        towardEndRef.current = false
        handleTouchEnd()
        // The original target still gets the end event after a streaming
        // replacement detaches it from the container's event path.
        const target = event.target
        if (y === undefined || !target) return
        touchDragRef.current = { origin: y, last: y, target }
        target.addEventListener('touchend', handleTouchEnd, { passive: true })
        target.addEventListener('touchcancel', handleTouchEnd, { passive: true })
      }
      const handleTouchMove = (event: TouchEvent) => {
        const currentY = event.touches[0]?.clientY
        const drag = touchDragRef.current
        if (!drag || currentY === undefined || currentY === drag.last) return
        touchMotionRef.current.until = performance.now() + READER_SCROLL_IDLE_MS
        // Measure intent from touch-down or the latest direction change. A slow
        // drag can travel a long way in steps smaller than the jitter threshold.
        const earlier = currentY > drag.last
        if (earlier ? drag.last < drag.origin : drag.last > drag.origin) drag.origin = drag.last
        drag.last = currentY
        if (currentY > drag.origin + 2) leaveBottomFollow()
        if (currentY < drag.origin - 2 && !shouldAutoScrollRef.current && !isAwayFromBottom()) rejoinBottom()
        towardEndRef.current = currentY < drag.origin - 2
        continuousPagingIntentRef.current = earlier ? 'earlier' : 'later'
        const distance = earlier ? container.scrollTop - (space?.top ?? 0) : container.scrollHeight - container.scrollTop - container.clientHeight - (space?.after() ?? 0)
        if (historyMode === 'continuous' && distance < historyPagingDistance(container)) handleScroll()
      }
      const handlePointerDown = (event: PointerEvent) => {
        if (event.pointerType !== 'touch') clearTouchPrepend()
        placedScrollRef.current = null
        markReaderScroll()
        // A fresh pointer gesture supersedes an unfinished earlier wheel leave.
        if (pendingUserLeaveBottomRef.current) setBottomFollow(false)
        pointerScrollInteractionRef.current = true
      }
      const handlePointerEnd = () => {
        pointerScrollInteractionRef.current = false
      }
      const handleWindowKeyDown = (event: KeyboardEvent) => {
        const target = event.target
        if (target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))) {
          return
        }
        // Scroll keys on a button in the timeline still scroll it, unless the button handles them
        // (the turn scrollbar); Space presses the button.
        if (target instanceof HTMLElement && target.tagName === 'BUTTON' && (event.key === ' ' || event.defaultPrevented || !container.contains(target))) {
          return
        }
        if (space && event.key === 'Home' && !event.defaultPrevented && target instanceof Node && container.contains(target)) {
          event.preventDefault()
          scrollToTop()
          continuousPagingIntentRef.current = 'earlier'
          if (!pendingScrollToTrueTopRef.current) handleScroll()
          return
        }
        if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) {
          const leavesBottom = ['ArrowUp', 'PageUp', 'Home'].includes(event.key) || (event.key === ' ' && event.shiftKey)
          placedScrollRef.current = null
          clearTouchPrepend()
          markReaderScroll()
          if (leavesBottom) leaveBottomFollow()
          else markUserViewportInteraction()
          towardEndRef.current = !leavesBottom
          continuousPagingIntentRef.current = leavesBottom ? 'earlier' : 'later'
        }
      }
      container.addEventListener('scroll', handleScroll)
      container.addEventListener('wheel', handleWheel, { passive: true })
      container.addEventListener('touchstart', handleTouchStart, { passive: true })
      container.addEventListener('touchmove', handleTouchMove, { passive: true })
      container.addEventListener('pointerdown', handlePointerDown, { passive: true })
      window.addEventListener('pointerup', handlePointerEnd)
      window.addEventListener('pointercancel', handlePointerEnd)
      window.addEventListener('keydown', handleWindowKeyDown)
      return () => {
        container.removeEventListener('scroll', handleScroll)
        container.removeEventListener('wheel', handleWheel)
        container.removeEventListener('touchstart', handleTouchStart)
        container.removeEventListener('touchmove', handleTouchMove)
        container.removeEventListener('pointerdown', handlePointerDown)
        window.removeEventListener('pointerup', handlePointerEnd)
        window.removeEventListener('pointercancel', handlePointerEnd)
        window.removeEventListener('keydown', handleWindowKeyDown)
      }
    }
  }, [space, handleTouchEnd, scrollToTop, checkSpace, captureCurrentViewportState, captureHistoryCommit, clearTouchPrepend, deferTouchPrepend, extendTimelineWindow, isReaderScrolling, isScrollReportStale, keepReaderInPlace, leaveBottomFollow, markReaderScroll, markUserViewportInteraction, messages, historyMode, windowedHistory, continuousWindowKey, archivePage, loadEarlierArchivePage, showContinuousWindow, showNewerHistory, mobileUi, setBottomFollow, showFullTimeline, updateBottomFollowState])

  // A refresh can finish without moving any mounted row. No native scroll
  // event will then deliver the input that arrived while paging was blocked.
  useEffect(() => {
    if (conversation && !archivePage.loading && continuousPagingIntentRef.current) handleScrollRef.current()
  }, [conversation, archivePage.loading])

  const updateCompactPrewarm = useCallback(async (compactPrewarm: 'off' | 'busy' | 'always' | null) => {
    const res = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/model`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ compactPrewarm }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data?.error || t('sessionMenu.prewarm.error'))
    mergeConfirmedSettings({ compactPrewarm: data.compactPrewarm, effectiveCompactPrewarm: data.effectiveCompactPrewarm, asyncCompact: data.asyncCompact })
  }, [mergeConfirmedSettings, sessionId, t])

  const updateSessionModel = useCallback(async (model: string | null) => {
    setModelBusy(true)
    setModelError(null)
    try {
      const res = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/model`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(model ? { model } : { clear: true }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.error || t('chat.error.updateModelStatus', { status: res.status }))
      mergeConfirmedSettings(data)
    } catch (error) {
      const message = error instanceof Error ? error.message : t('chat.error.updateModel')
      setModelError(message)
      throw error
    } finally {
      setModelBusy(false)
    }
  }, [mergeConfirmedSettings, sessionId])

  const updateSessionNode = useCallback(async (nodeId: string, signal: AbortSignal) => {
    const response = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/node`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nodeId }),
      signal,
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(data?.error || t('chat.error.switchNode'))
    signal.throwIfAborted()
    mergeConfirmedSettings({
      currentNode: data.session.currentNode,
      cwd: data.session.cwd,
    })
  }, [mergeConfirmedSettings, sessionId])

  const updateSessionCwd = useCallback(async (cwd: string) => {
    const response = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/cwd`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd }),
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(data?.error || t('chat.header.cwdFailed'))
    mergeConfirmedSettings({ cwd: typeof data.cwd === 'string' ? data.cwd : undefined })
  }, [mergeConfirmedSettings, sessionId])

  const updateChildModel = useCallback(async (model: string | null) => {
    setModelBusy(true)
    setModelError(null)
    try {
      const res = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/child-model`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(model ? { model } : { clear: true }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.error || t('chat.error.updateChildModelStatus', { status: res.status }))
      mergeConfirmedSettings(data)
    } catch (error) {
      const message = error instanceof Error ? error.message : t('chat.error.updateChildModel')
      setModelError(message)
      throw error
    } finally {
      setModelBusy(false)
    }
  }, [mergeConfirmedSettings, sessionId])

  const updateSessionEffort = useCallback(async (effort: string | null) => {
    setModelBusy(true); setModelError(null)
    try {
      const res = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/model`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ effort }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.error || t('chat.error.updateEffortStatus', { status: res.status }))
      mergeConfirmedSettings(data)
    } catch (error) { setModelError(error instanceof Error ? error.message : t('chat.error.updateEffort')); throw error }
    finally { setModelBusy(false) }
  }, [mergeConfirmedSettings, sessionId])

  const updateChildEffort = useCallback(async (effort: string | null) => {
    setModelBusy(true); setModelError(null)
    try {
      const res = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/child-model`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ childEffortDefault: effort }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.error || t('chat.error.updateChildEffortStatus', { status: res.status }))
      mergeConfirmedSettings(data)
    } catch (error) { setModelError(error instanceof Error ? error.message : t('chat.error.updateChildEffort')); throw error }
    finally { setModelBusy(false) }
  }, [mergeConfirmedSettings, sessionId])

  useLayoutEffect(() => keepAttachedBottom())

  // The persistent snapshot is part of the model's context in every view; only active history
  // draws it as a timeline row.
  const persistentSnapshotMessage = useMemo<Message | null>(() => {
    if (webUiIdentityMode || !persistentMemorySnapshot.trim()) {
      return null
    }

    return {
      role: 'tool',
      parts: [{ text: persistentMemorySnapshot }],
      __meta: {
        timestamp: -1,
        synthetic: 'persistentMemorySnapshot',
      },
    }
  }, [webUiIdentityMode, persistentMemorySnapshot])
  const { start: continuousWindowStart, end: continuousWindowEnd } = useMemo(() => {
    let start = continuousWindowKey === null ? Math.max(0, messages.length - tailRowCount)
      : Math.max(0, messages.findIndex(message => getMessageStableKey(message, 0) === continuousWindowKey))
    let end = Math.min(messages.length, start + Math.max(historyWindowSize, continuousWindowKey === null ? tailRowCount : heldRowCount))
    if (historyMode === 'continuous' && continuousProtectedRange) {
      const protectedStart = messages.findIndex(message => getMessageViewportAnchorKey(message) === continuousProtectedRange.startKey)
      const protectedEnd = messages.findIndex(message => getMessageViewportAnchorKey(message) === continuousProtectedRange.endKey) + 1
      if (protectedStart >= 0 && protectedEnd > protectedStart) {
        // Keep the pixel buffer even when a collapsed process spans hundreds of sources.
        // A delayed page must not mount an unrelated, arbitrarily large prefix to reach it.
        start = Math.max(protectedStart - historyWindowSize, Math.min(start, protectedStart))
        end = Math.min(messages.length, protectedEnd + historyWindowSize, Math.max(end, protectedEnd))
      }
    }
    // A command reply follows the last committed row without consuming a server page slot.
    if (sourceMode === 'continuous') while (messages[end]?.__meta?.temporary) end++
    return { start, end }
  }, [continuousWindowKey, continuousProtectedRange, heldRowCount, historyMode, messages, tailRowCount, sourceMode, historyWindowSize])
  const snapshotSystemMessage = sourceMode === 'continuous' || windowedHistory && (archivePage.hasEarlier || continuousWindowStart > 0) ? null : persistentSnapshotMessage
  continuousWindowRangeRef.current = { start: continuousWindowStart, count: continuousWindowEnd - continuousWindowStart }
  const visibleMessages = useMemo(() => {
    if (historyMode === 'continuous') return messages.slice(continuousWindowStart, continuousWindowEnd)
    if (showFullTimeline || messages.length <= DEFAULT_VISIBLE_TIMELINE_MESSAGES) {
      return messages
    }
    return messages.slice(-DEFAULT_VISIBLE_TIMELINE_MESSAGES)
  }, [continuousWindowStart, continuousWindowEnd, historyMode, messages, showFullTimeline])

  // A window bounded after a target does not mount the live tail, its status or previews.
  const timelineClippedAfter = timelineWindow.key !== null && timelineWindow.after !== undefined
  const displayingLatest = !timelineClippedAfter && (historyMode === 'active' || !archivePage.hasLater && continuousWindowStart + visibleMessages.length >= messages.length)
  continuousWindowAtLatestRef.current = displayingLatest
  const manageConnections = !webUiIdentityMode && !isMember()
  const connectionAgent = sessionRecord ? sessionRecord.agent || sessionAgent(sessionRecord.id) : null
  const connectionAtLatest = historyMode === 'active' || !archivePage.hasLater && continuousWindowEnd >= messages.length
  const inputQueued = queuedMessages.some(message => getTurnKind(message) === 'user')
  const connectionCard = useMemo<ConnectionCardHost>(() => ({
    agent: connectionAgent, admin: manageConnections, atLatest: connectionAtLatest, queued: inputQueued, onOpenConnections,
    onContinue: noControls ? undefined : provider => handleSend({ text: t(provider === 'github' ? 'connections.github.continueMessage' : 'connections.card.continueMessage'), attachments: [] }),
  }), [connectionAgent, manageConnections, connectionAtLatest, inputQueued, onOpenConnections, noControls, handleSend, t])
  const hiddenMessageCount = messages.length - visibleMessages.length
  // Mounting a piece above the reader is a prepend like loading an earlier page.
  const historyRevision = useMemo(() => [historyMode === 'continuous' ? visibleMessages : showFullTimeline, timelineWindowPrepends], [historyMode, visibleMessages, showFullTimeline, timelineWindowPrepends])

  // The reader asked for the end and follows it once its page is here.
  const loadingLatest = archivePage.loading && archivePage.direction === 'latest'
  useEffect(() => {
    if (historyMode !== 'continuous' || !archivePage.hasLater || loadingLatest) return
    setBottomFollow(false)
    setContinuousWindowKey(previous => previous ?? (messages.length ? getMessageStableKey(messages[continuousWindowStart], 0) : null))
  }, [archivePage.hasLater, continuousWindowStart, historyMode, loadingLatest, messages, setBottomFollow])

  const searchFields = useMemo(() => searchOpen ? projectSessionSearchFields(messages, timelineView, { showInterAgentMessages, showCommentary }) : [], [timelineView, messages, searchOpen, showInterAgentMessages, showCommentary])
  const localSearchQuery = findWholeSession ? searchQuery.trim() : searchQuery
  const searchMatches = useMemo(() => findSessionSearchMatches(searchFields, localSearchQuery), [searchFields, localSearchQuery])
  const currentSearchIndex = searchMatches.findIndex(match => match.id === searchMatchId)
  const selectedSearchMatch = searchMatches[currentSearchIndex >= 0 || findWholeSession ? currentSearchIndex : 0] || null

  const loadSearchHistory = useCallback(() => {
    const history = readSearchHistory()
    searchHistoryRef.current = history
    return history
  }, [])

  const recordSearchHistory = useCallback((query: string) => {
    if (!query.trim()) return
    const history = [query, ...searchHistoryRef.current.filter(item => item !== query)].slice(0, SEARCH_HISTORY_LIMIT)
    searchHistoryRef.current = history
    writeSearchHistory(history)
  }, [])

  // Reconnect may report an idle Session before the newly committed reply arrives.
  const catchingUp = conversation && display.latestSeq < (sessionRecord?.latestMessageSeq ?? 0)
  const lastDraft = useRef<{ sessionId: string; message: Message | null }>()
  const streamingAssistantMessage = useMemo(() => {
    if (catchingUp && !streamingAssistantDraft && lastDraft.current?.sessionId === sessionId) return lastDraft.current.message
    return buildStreamingAssistantMessage(streamingAssistantDraft)
  }, [catchingUp, sessionId, streamingAssistantDraft])
  useLayoutEffect(() => { lastDraft.current = { sessionId, message: streamingAssistantMessage } }, [sessionId, streamingAssistantMessage])

  const [queuedEvents, queuedRows] = useMemo(() => {
    const events = conversation && !plainPresentation ? queuedMessages.filter(isQueuedEvent) : []
    return [events, events.length ? queuedMessages.filter(message => !events.includes(message)) : queuedMessages]
  }, [conversation, plainPresentation, queuedMessages])

  // Conversation hides model bookkeeping; technical views retain the existing snapshot and rows.
  const timelineMessages = useMemo(() => {
    const shown = visibleMessages.some(isEffortChangeMessage) ? visibleMessages.filter(message => !isEffortChangeMessage(message)) : visibleMessages
    const baseMessages = timelineView === 'conversation'
      ? shown.filter(message => !isInternalTimelineMessage(message))
      : snapshotSystemMessage ? [snapshotSystemMessage, ...shown] : shown
    if (!displayingLatest) return baseMessages
    const live = streamingAssistantMessage ? [...baseMessages, streamingAssistantMessage] : baseMessages
    if (!conversation || !queuedRows.length) return live
    const ids = new Set(live.map(getClientMessageId).filter(Boolean))
    return [...live, ...queuedRows.filter(message => !ids.has(getClientMessageId(message)))]
  }, [timelineView, snapshotSystemMessage, streamingAssistantMessage, visibleMessages, displayingLatest, conversation, queuedRows])
  useLayoutEffect(() => {
    const content = messagesContentRef.current
    if (!space || !content) return
    const mounted = timelineWindowStateRef.current
    const positioning = shouldAutoScrollRef.current || !!jumpRef.current || pendingViewportRestoreRef.current?.kind === 'state' || pendingScrollToTrueTopRef.current
    space.layout(content, !!(archivePage.hasEarlier || continuousWindowStart || mounted.hiddenBefore), !displayingLatest, positioning, mounted.mounted)
    if (!positioning) keepReaderInPlace()
    if (!positioning || space.needsFirstReserve) checkSpace()
  })
  useLayoutEffect(() => keepAttachedBottom(true), [keepAttachedBottom, timelineMessages, queuedMessages, timelineWindow])

  // The visible area is mounted before paint; the 500px reading buffer follows one bounded
  // piece per frame, so a long history never mounts in one task.
  const checkTimelineBuffer = useCallback(() => {
    if (timelineFillFrameRef.current !== null) return
    timelineFillFrameRef.current = window.requestAnimationFrame(() => {
      timelineFillFrameRef.current = null
      const container = messagesContainerRef.current
      const mounted = timelineWindowStateRef.current
      if (!container || isScrollReportStale(container) || (!mounted.hiddenBefore && !mounted.hiddenAfter) || pendingViewportRestoreRef.current?.kind === 'state') return
      const { scrollTop, scrollHeight, clientHeight } = container
      // A requested earlier page mounts with every item above the reader when it arrives.
      if (mounted.hiddenBefore && scrollTop - (space?.top ?? 0) < HISTORY_PRELOAD_DISTANCE_PX && !archiveLoadingRef.current) {
        if (!deferTouchPrepend()) extendTimelineWindow('earlier')
      } else if (mounted.hiddenAfter && scrollHeight - scrollTop - clientHeight - (space?.after() ?? 0) < HISTORY_PRELOAD_DISTANCE_PX) extendTimelineWindow('later')
    })
  }, [deferTouchPrepend, extendTimelineWindow, isScrollReportStale, space])
  useEffect(() => () => {
    if (timelineFillFrameRef.current !== null) window.cancelAnimationFrame(timelineFillFrameRef.current)
    timelineFillFrameRef.current = null
  }, [])
  useLayoutEffect(() => {
    const mounted = timelineWindowStateRef.current
    // A target window that reached the last item mounts the live tail again.
    if (timelineWindow.key !== null && timelineWindow.after !== undefined && !mounted.hiddenAfter && mounted.mounted) {
      setTimelineWindow({ key: timelineWindow.key, before: timelineWindow.before })
      return
    }
    // A detached reader's first mounted item stays mounted while later rows arrive, so rows
    // above the reader are never removed under it. A target window queued in the same commit
    // (the question dock reveals from its own layout effect, before this one) wins.
    if (!shouldAutoScrollRef.current && timelineWindow.key === null && mounted.firstKey) {
      const firstKey = mounted.firstKey
      setTimelineWindow(current => current.key === null ? { key: firstKey, before: 0 } : current)
      return
    }
    if (!mounted.hiddenBefore && !mounted.hiddenAfter) return
    const container = messagesContainerRef.current
    if (mounted.hiddenBefore && container && container.clientHeight > 0 && container.scrollHeight - (space?.top ?? 0) <= container.clientHeight) {
      extendTimelineWindow('earlier')
      return
    }
    checkTimelineBuffer()
  }, [checkTimelineBuffer, extendTimelineWindow, timelineWindow, timelineMessages])

  const navigateSearch = useCallback((match: typeof selectedSearchMatch) => {
    if (!match) return
    setSearchMatchId(match.id)
    jump({ index: fieldMountIndex(match), place: 'context', find: () => searchRangeRef.current })
  }, [jump])

  const closeSearch = useCallback(() => {
    recordSearchHistory(searchQuery)
    setSearchOpen(false)
    setSearchQuery('')
    setSearchMatchId(null)
    setFindWholeSession(false)
    searchHistoryIndexRef.current = null
    searchHistoryDraftRef.current = ''
    lastSearchQueryRef.current = ''
    searchReturnFocusRef.current?.focus({ preventScroll: true })
    searchReturnFocusRef.current = null
  }, [recordSearchHistory, searchQuery])

  const navigateSearchHistory = useCallback((direction: -1 | 1): boolean => {
    const history = searchHistoryRef.current
    const currentIndex = searchHistoryIndexRef.current
    if (!history.length) return false

    if (direction < 0) {
      if (currentIndex === null) searchHistoryDraftRef.current = searchQuery
      const nextIndex = currentIndex === null ? 0 : Math.min(currentIndex + 1, history.length - 1)
      searchHistoryIndexRef.current = nextIndex
      setSearchQuery(history[nextIndex])
      setSearchMatchId(null)
      return true
    }

    if (currentIndex === null) return false
    if (currentIndex === 0) {
      searchHistoryIndexRef.current = null
      setSearchQuery(searchHistoryDraftRef.current)
    } else {
      const nextIndex = currentIndex - 1
      searchHistoryIndexRef.current = nextIndex
      setSearchQuery(history[nextIndex])
    }
    setSearchMatchId(null)
    return true
  }, [searchQuery])

  const stepSearch = useCallback((direction: -1 | 1) => {
    if (!searchMatches.length) return
    if (currentSearchIndex < 0) { navigateSearch(searchMatches[0]); return }
    const index = currentSearchIndex
    navigateSearch(searchMatches[(index + direction + searchMatches.length) % searchMatches.length])
  }, [currentSearchIndex, navigateSearch, searchMatches])

  const lastSearchQueryRef = useRef('')
  useEffect(() => {
    if (!searchOpen) return
    if (findWholeSession) { lastSearchQueryRef.current = searchQuery; return }
    const queryChanged = lastSearchQueryRef.current !== searchQuery
    if (!queryChanged && currentSearchIndex >= 0) return
    if (queryChanged) {
      lastSearchQueryRef.current = searchQuery
      setSearchMatchId(null)
    }
    if (!searchMatches.length) return
    // Let a person finish typing before mounting a loaded-but-windowed old row.
    const timer = window.setTimeout(() => navigateSearch(searchMatches[0]), 150)
    return () => window.clearTimeout(timer)
  }, [currentSearchIndex, findWholeSession, navigateSearch, searchMatches, searchOpen, searchQuery])

  useEffect(() => { if (searchOpen) { searchInputRef.current?.focus(); searchInputRef.current?.select() } }, [searchOpen])

  const activateSearch = useCallback((selectedText?: string | null) => {
    loadSearchHistory()
    setSearchOpen(true)
    if (selectedText && selectedText.trim()) {
      setSearchQuery(selectedText)
      setSearchMatchId(null)
      searchHistoryIndexRef.current = null
      searchHistoryDraftRef.current = ''
    }
    searchInputRef.current?.focus()
    searchInputRef.current?.select()
  }, [loadSearchHistory])

  useEffect(() => {
    if (!searchShortcutActive) return
    const onFindShortcut = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== 'f' || !(event.ctrlKey || event.metaKey)
        || event.altKey || event.shiftKey || event.isComposing) return
      const selectedText = getSelectedFindText()
      event.preventDefault()
      activateSearch(selectedText)
    }
    window.addEventListener('keydown', onFindShortcut)
    return () => window.removeEventListener('keydown', onFindShortcut)
  }, [activateSearch, searchShortcutActive])
  useLayoutEffect(() => {
    setSearchOpen(false)
    setSearchQuery('')
    setSearchMatchId(null)
    setFindWholeSession(false)
    searchHistoryIndexRef.current = null
    searchHistoryDraftRef.current = ''
    lastSearchQueryRef.current = ''
    searchReturnFocusRef.current = null
  }, [sessionId])

  // execId links between a background command's receipt and its completion event. A mounted
  // counterpart is scrolled to directly; a loaded one hidden in a collapsed group or older window
  // is revealed with the same targeting Search uses.
  const execLinkIndex = useMemo(() => indexExecLinks(messages), [messages])
  const [execTarget, setExecTarget] = useState<SessionSearchMatch | null>(null)
  const [execReveal, setExecReveal] = useState<ExecLinkController['reveal']>()
  const jumpToExec = useCallback((execId: string, role: ExecLinkRole) => {
    const target = counterpartRole(role)
    if (!(target === 'receipt' ? execLinkIndex.receipts : execLinkIndex.completions).has(execId)) return
    let field: SearchField | undefined
    if (!findExecLink(committedTimelineRef.current, execId, target)) {
      const query = `[${execId}]`
      if (timelineView === 'conversation') {
        const index = messages.findIndex(message => findExecLinkMessageIndex(message.conversation?.attachments ?? [], execId, target) >= 0)
        const row = messages[index]?.conversation
        const attachments = row?.attachments
        if (!row || !attachments) return
        const seq = attachments[findExecLinkMessageIndex(attachments, execId, target)].__meta?.seq
        if (!seq) return
        setExecReveal({ row: row.key, seq, execId, role: target, ready: () => {
          jump({ index, direct: true, place: 'context', flash: true, find: timeline => findExecLink(timeline, execId, target) })
        } })
        jump({ index, place: 'context', find: timeline => timeline.querySelector(`[data-activity-key="${CSS.escape(row.key)}"]`) })
        return
      }
      field = projectSessionSearchFields(messages, timelineView, { showInterAgentMessages, showCommentary })
        .find(candidate => candidate.surface === (target === 'receipt' ? 'response' : 'system') && candidate.text.includes(query + ' '))
      setExecTarget(field ? { ...field, id: `exec:${execId}:${target}`, offset: field.text.indexOf(query), ordinal: 0, query } : null)
    }
    jump({
      index: field ? fieldMountIndex(field) : findExecLinkMessageIndex(messages, execId, target), rows: field ? undefined : 'timeline',
      direct: true, place: 'context', flash: true, find: timeline => findExecLink(timeline, execId, target),
    })
  }, [execLinkIndex, jump, messages, showCommentary, showInterAgentMessages, timelineView])
  useLayoutEffect(() => { setExecTarget(null); setExecReveal(undefined) }, [sessionId, searchOpen, timelineView])
  const execLinkController = useMemo<ExecLinkController>(() => ({
    hasCounterpart: (execId, role) => (counterpartRole(role) === 'receipt' ? execLinkIndex.receipts : execLinkIndex.completions).has(execId),
    jump: jumpToExec, reveal: execReveal,
  }), [execLinkIndex, jumpToExec, execReveal])

  useLayoutEffect(() => {
    const registry = CSS.highlights
    registry?.delete(searchHighlightName)
    searchRangeRef.current = null
    if (!searchOpen || !selectedSearchMatch || selectedSearchMatch.id !== searchMatchId) return
    const timeline = committedTimelineRef.current
    const surface = timeline ? findSearchSurface(timeline, selectedSearchMatch) : null
    // The whole-Session count is of messages, so every match in the current one is marked.
    const ordinal = surface ? renderedOrdinal(surface, selectedSearchMatch.query, selectedSearchMatch.ordinal) : 0
    const ranges = surface ? findRenderedMatchRanges(surface, selectedSearchMatch.query, findWholeSession ? undefined : ordinal) : []
    const range = ranges[findWholeSession ? ordinal : 0]
    if (!range) return
    searchRangeRef.current = range
    if (registry && typeof Highlight === 'function') {
      const highlight = new Highlight()
      // Each surface is read once, whatever its number of matches: its first match stands for it.
      const surfaces = new Set<Element | null>([surface])
      if (findWholeSession) for (const match of searchMatches) {
        if (match.ordinal !== 0 || match.sourceIndex !== selectedSearchMatch.sourceIndex) continue
        const other = findSearchSurface(timeline!, match)
        if (!other || surfaces.has(other)) continue
        surfaces.add(other)
        for (const item of findRenderedMatchRanges(other, match.query)) highlight.add(item)
      }
      for (const item of ranges) highlight.add(item)
      registry.set(searchHighlightName, highlight)
    }
    return () => { registry?.delete(searchHighlightName) }
  }, [findWholeSession, jumpRevision, outputRevision, searchHighlightName, searchMatchId, searchMatches, searchOpen, selectedSearchMatch, showFullTimeline, timelineMessages])

  useLayoutEffect(() => {
    if (!pendingScrollToTrueTopRef.current) return
    const container = messagesContainerRef.current
    if (!container || (historyMode === 'active' && !showFullTimeline)) return
    container.scrollTop = space?.top ?? 0
    forgetReadingPlace()
    captureCurrentViewportState()
    pendingScrollToTrueTopRef.current = false
  })

  useEffect(() => {
    if (historyMode === 'continuous' || showFullTimeline || !historyLoaded || messages.length <= DEFAULT_VISIBLE_TIMELINE_MESSAGES) return
    const container = messagesContainerRef.current
    const content = messagesContentRef.current
    if (!container || !content) return
    const expandIfNoUpwardScroll = () => {
      if (container.scrollHeight <= container.clientHeight + 1) setShowFullTimeline(true)
    }
    expandIfNoUpwardScroll()
    const observer = new ResizeObserver(expandIfNoUpwardScroll)
    observer.observe(content)
    return () => observer.disconnect()
  }, [historyLoaded, messages.length, showFullTimeline, timelineMessages])

  useLayoutEffect(() => {
    userInteractionVersionRef.current += 1
    continuousPagingIntentRef.current = null
    capturedInteractionVersionRef.current = userInteractionVersionRef.current
    dropJump()
    pendingScrollToTrueTopRef.current = false
    const storedState = getStoredChatViewportState(viewportSessionId, historyMode)
    const state = storedState || { kind: 'bottom' as const }
    openingViewportVersionRef.current = storedState ? null : userInteractionVersionRef.current
    openingViewportHeldRef.current = null
    currentViewportStateRef.current = state
    pendingContentResizeRef.current = null
    forgetReadingPlace()
    readerScrollUntilRef.current = 0
    pendingViewportRestoreRef.current = { kind: 'state', state, interactionVersion: userInteractionVersionRef.current }
    setBottomFollow(state.kind === 'bottom')
  }, [dropJump, historyMode, viewportSessionId, setBottomFollow])

  useLayoutEffect(() => {
    const held = openingViewportHeldRef.current
    if (held !== null) {
      // The opening position was not the user's choice: once the conversation moves on
      // without the user scrolling, follow the latest message again.
      if (held.version !== userInteractionVersionRef.current) openingViewportHeldRef.current = null
      else if (!getOpeningChatViewportState(timelineMessages)) {
        openingViewportHeldRef.current = null
        pendingViewportRestoreRef.current = { kind: 'state', state: { kind: 'bottom' }, interactionVersion: held.version }
      }
      return
    }
    const version = openingViewportVersionRef.current
    if (version === null) return
    if (historyMode === 'continuous' ? !archivePage.loaded || !continuousHistoryReady : !historyLoaded) return
    openingViewportVersionRef.current = null
    if (version !== userInteractionVersionRef.current) return
    const state = getOpeningChatViewportState(timelineMessages)
    if (!state) return
    // Hand the opening position to the ordinary restore below.
    openingViewportHeldRef.current = { version, state }
    // Supersede any resize correction captured for the empty timeline.
    pendingContentResizeRef.current = null
    currentViewportStateRef.current = state
    pendingViewportRestoreRef.current = { kind: 'state', state, interactionVersion: version }
    setBottomFollow(false)
  }, [historyMode, archivePage.loaded, continuousHistoryReady, historyLoaded, timelineMessages, setBottomFollow])

  useLayoutEffect(() => {
    const pending = pendingViewportRestoreRef.current
    if (!pending) return

    if (pending.interactionVersion !== userInteractionVersionRef.current) {
      pendingViewportRestoreRef.current = null
      return
    }

    if (pending.kind === 'state') {
      if (applyViewportState(pending.state)) {
        // An anchor without enough mounted rows above or below to reach its offset
        // mounts another piece and restores again.
        if (pending.state.kind === 'anchor' && extendTimelineForAnchor(pending.state)) return
        pendingViewportRestoreRef.current = null
        return
      }

      if (historyMode === 'continuous' && pending.state.kind === 'anchor') {
        const messageKey = pending.state.messageKey
        const index = messages.findIndex(message => getMessageViewportAnchorKey(message) === messageKey)
        if (index >= 0 && (index < continuousWindowStart || index >= continuousWindowStart + visibleMessages.length)) {
          showHistoryAround(index)
          return
        }
      }

      if (historyMode === 'active' && pending.state.kind === 'anchor' && !showFullTimeline && messages.length > DEFAULT_VISIBLE_TIMELINE_MESSAGES) {
        setShowFullTimeline(true)
        return
      }

      if (pending.state.kind === 'anchor') {
        const messageKey = pending.state.messageKey
        const anchored = visibleMessages.find(message => getMessageViewportAnchorKey(message) === messageKey)
        // A loaded anchor outside the mounted window mounts the rows around it.
        const anchorMounted = !!committedTimelineRef.current && Array.from(committedTimelineRef.current.querySelectorAll<HTMLElement>(CHAT_MESSAGE_ANCHOR_SELECTOR))
          .some(element => element.getAttribute('data-chat-message-anchor-key') === messageKey)
        if (anchored && !anchorMounted && timelineWindow.key !== getMessageStableKey(anchored, 0)) {
          showTimelineAround(anchored, true)
          return
        }
      }

      // Prepared rows mount before the Workbench assigns its first pane rectangle.
      // Do not mistake that unavailable viewport for a missing saved anchor.
      if (!isContentLayoutReady() || (historyMode === 'continuous' ? !archivePage.loaded || !continuousHistoryReady : !historyLoaded)) return
      const fallbackState: ChatViewportState = { kind: 'bottom' }
      pendingViewportRestoreRef.current = null
      applyViewportState(fallbackState)
      return
    }

    if (historyMode === 'continuous' && pending.protectedRange) {
      const { startKey, endKey } = pending.protectedRange
      const contains = (key: string) => visibleMessages.some(message => getMessageViewportAnchorKey(message) === key)
      if ((!contains(startKey) || !contains(endKey))
        && (continuousProtectedRange?.startKey !== startKey || continuousProtectedRange?.endKey !== endKey)) {
        setContinuousProtectedRange(pending.protectedRange)
        return
      }
    }

    const scroller = messagesContainerRef.current
    if (pending.reply && scroller?.contains(pending.reply.element)) {
      const offset = pending.reply.element.getBoundingClientRect().top - scroller.getBoundingClientRect().top
      readingPlaceRef.current = null
      scrollTimelineBy(scroller, offset - pending.reply.offset)
      pendingViewportRestoreRef.current = null
      const state = readCurrentViewportState(-1)
      if (state?.kind === 'anchor') currentViewportStateRef.current = state
      return
    }
    if (applyViewportAnchorCandidates(pending.anchors)) {
      pendingViewportRestoreRef.current = null
      return
    }

    if (!isContentLayoutReady() || (historyMode === 'active' ? !showFullTimeline || !historyLoaded : !archivePage.loaded || !continuousHistoryReady)) return

    const container = messagesContainerRef.current
    if (!container) return
    container.scrollTop = pending.scrollTop + (container.scrollHeight - pending.scrollHeight)
    forgetReadingPlace()
    writtenScrollTopRef.current = container.scrollTop
    pendingViewportRestoreRef.current = null
    setBottomFollow(false)

    const nextState = readCurrentViewportState(CHAT_BOTTOM_FOLLOW_REJOIN_THRESHOLD_PX)
    capturedInteractionVersionRef.current = userInteractionVersionRef.current
    if (nextState?.kind === 'anchor') {
      currentViewportStateRef.current = nextState
      storeChatViewportState(viewportSessionId, nextState, historyMode)
    }
  }, [applyViewportAnchorCandidates, applyViewportState, extendTimelineForAnchor, historyLoaded, isContentLayoutReady, messages.length, readCurrentViewportState, setBottomFollow, showFullTimeline, showTimelineAround, timelineMessages, timelineWindow, viewportSessionId, historyMode, archivePage.loaded, continuousHistoryReady, continuousWindowStart, continuousWindowKey, continuousProtectedRange, visibleMessages])

  // Carries on with a jump in each commit from the one it asked for: lands, mounts a loaded
  // message, loads the pages around an unloaded one, or gives up.
  useLayoutEffect(() => {
    const pending = jumpRef.current
    if (!pending || pending.revision !== jumpRevision) return
    const { seq } = pending
    // A folded source must be explicitly identified by the server (there can be gaps).
    const index = seq === undefined ? -1 : messages.findIndex(message => message.__meta?.seq === seq || message.conversation?.targetSeq === seq)
    jumpRef.current = null
    if (landJump(pending, true)) { pending.settle?.(true); return }
    jumpRef.current = pending
    if (index >= 0 && !pending.mounted) { mountJump(pending, index); return }
    if (index < 0 && seq !== undefined && historyMode === 'continuous') {
      if (!pending.page) {
        // Scrubbing through unloaded history loads only where it stops.
        pending.page = 'loading'
        if (turnLoadTimerRef.current !== null) window.clearTimeout(turnLoadTimerRef.current)
        turnLoadTimerRef.current = window.setTimeout(() => {
          turnLoadTimerRef.current = null
          if (jumpRef.current !== pending) return
          const loaded = () => {
            if (jumpRef.current !== pending) return
            pending.page = 'loaded'
            pending.mounted = false
            wakeJump(pending)
          }
          void loadArchivePage('around', () => jumpRef.current === pending ? null : false, seq).then(loaded, loaded)
        }, 120)
        return
      }
      if (pending.page === 'loading' || !historySettled) return
    }
    // The rows around the target are mounted and none shows it (the view leaves it out), or the
    // load didn't bring it (cleared or deleted history, which only the History view still reads).
    dropJump()
    // A message jump returns from the page it loaded to the latest messages.
    if (pending.exact && pending.page && index < 0) handleBottomNavigation()
    pending.settle?.(false)
  }, [historyMode, historySettled, jumpRevision, loadArchivePage, messages, showFullTimeline, timelineMessages, timelineWindow])

  // A question's timeline card, for the dock: left alone when fully visible, otherwise its top
  // goes to the top of the visible timeline. The composer, with the dock, overlays the timeline's
  // bottom. An attached reader is judged where the dock's resize is about to pin it.
  const showQuestionCard = useCallback(({ id, callSeq }: QuestionRecord) => {
    const container = messagesContainerRef.current
    const card = container && findQuestionCard(committedTimelineRef.current, id)
    if (!container || !card) return
    const viewportTop = container.getBoundingClientRect().top
    const offset = card.getBoundingClientRect().top - viewportTop
    const inset = Math.max(8, parseFloat(getComputedStyle(container).scrollPaddingTop) || 0)
    const composer = chatRootRef.current?.querySelector<HTMLElement>('.foxwarm-chat-composer')
    const visibleBottom = composer
      ? Math.min(container.clientHeight, composer.getBoundingClientRect().top + (parseFloat(getComputedStyle(composer).paddingTop) || 0) - viewportTop)
      : container.clientHeight
    const pinned = shouldAutoScrollRef.current ? Math.max(0, container.scrollHeight - container.clientHeight - container.scrollTop) : 0
    if (offset - pinned >= inset && offset - pinned + card.offsetHeight <= visibleBottom) return
    jump({ seq: callSeq, direct: true, find: () => card })
  }, [jump])
  const revealQuestionCard = useCallback((record: QuestionRecord) => {
    const { id, callSeq } = record
    if (callSeq === undefined) return
    if (!findQuestionCard(committedTimelineRef.current, id)) {
      // Continuous history goes to the asking message first, loading it when needed.
      jump(historyMode === 'continuous'
        ? { seq: callSeq, find: (timeline, reached) => findMessageRow(timeline, callSeq, reached), settle: shown => { if (shown) showQuestionCard(record) } }
        : { seq: callSeq, find: timeline => findQuestionCard(timeline, id) })
      return
    }
    // A mounted card is judged two frames later: the dock's resize reaches the Composer offset and
    // the timeline's bottom spacer through ResizeObservers, and an attached reader is pinned to
    // the new bottom first.
    dropJump()
    questionFrameRef.current = window.requestAnimationFrame(() => {
      questionFrameRef.current = window.requestAnimationFrame(() => {
        questionFrameRef.current = null
        showQuestionCard(record)
      })
    })
  }, [dropJump, historyMode, jump, showQuestionCard])
  const questionCards = useMemo(() => ({
    // Active history after compaction no longer holds the asking message.
    reachable: ({ callSeq }: QuestionRecord) => callSeq !== undefined && (historyMode === 'continuous' || messages.some(message => message.__meta?.seq === callSeq)),
    reveal: revealQuestionCard,
  }), [historyMode, messages, revealQuestionCard])

  // Global search opens a Session at a message (D-webui-global-search). Continuous history
  // reaches an Archive sequence its projection holds, like the turn scrollbar; active history
  // shows only a loaded message. Either way the jump settles once: shown (the row reached is
  // highlighted briefly) or not, which sends the caller to the History view.
  const revealMessage = useCallback((seq: number, settle: (shown: boolean) => void) => jump({
    seq, exact: true, flash: true, settle, find: (timeline, reached) => findMessageRow(timeline, seq, reached),
  }), [jump])
  useMessageRevealRequests([sessionId, canonicalSessionId], historyMode === 'continuous' ? archivePage.loaded && continuousHistoryReady : historyLoaded, revealMessage)

  // Find over the whole Session (D-webui-find-whole-session). It counts messages, newest first,
  // so earlier ones found later never move the current one. A match loads and shows like any
  // message jump; one the view can't show leaves the timeline where it is.
  const wholeFind = useSessionFind(viewportSessionId, searchQuery, timelineView === 'conversation' ? 'conversation' : 'detailed', searchOpen && findWholeSession)
  const [wholeFindSeq, setWholeFindSeq] = useState<number | null>(null)
  const [wholeFindHidden, setWholeFindHidden] = useState(false)
  const wholeFindSeqRef = useRef<number | null>(null)
  // The jump this Find started, while it loads; a quote's or the scrollbar's isn't Find's to drop.
  const wholeFindJumpRef = useRef<PendingJump | null>(null)
  const wholeFindIndex = wholeFindSeq === null ? -1 : wholeFind.seqs.indexOf(wholeFindSeq)
  const showLoadedFindRef = useRef<(seq: number) => boolean>(() => false)
  showLoadedFindRef.current = seq => {
    // A tool result is drawn, and matched, in the row of the call before it.
    const match = searchMatches.find(item => {
      const source = messages[item.sourceIndex]
      return (source?.__meta?.seq ?? 0) + (item.surface === 'response' && source?.role === 'model' ? 1 : 0) === seq
    })
    if (match) navigateSearch(match)
    return !!match
  }
  const goToWholeFind = useCallback((seq: number) => {
    wholeFindSeqRef.current = seq
    setWholeFindSeq(seq)
    setWholeFindHidden(false)
    if (showLoadedFindRef.current(seq)) return
    setSearchMatchId(null)
    revealMessage(seq, shown => {
      if (wholeFindSeqRef.current !== seq) return
      if (shown) showLoadedFindRef.current(seq)
      else setWholeFindHidden(true)
    })
    wholeFindJumpRef.current = jumpRef.current
  }, [revealMessage])
  // Another query or view, closing Find and leaving the whole-Session scope end this Find.
  useLayoutEffect(() => {
    if (wholeFindJumpRef.current && jumpRef.current === wholeFindJumpRef.current) dropJump()
    wholeFindJumpRef.current = null
    wholeFindSeqRef.current = null
    setWholeFindSeq(null)
    setWholeFindHidden(false)
    if (wholeFind.key) setSearchMatchId(null)
  }, [dropJump, wholeFind.key])
  useEffect(() => {
    if (wholeFindSeq === null && wholeFindSeqRef.current === null && wholeFind.seqs.length) goToWholeFind(wholeFind.seqs[0])
  }, [goToWholeFind, wholeFind.seqs, wholeFindSeq])
  const stepWholeFind = (direction: -1 | 1) => {
    const { seqs, status } = wholeFind
    if (!seqs.length) return
    // Previous goes to earlier messages. The ends join once every match is known.
    const next = wholeFindIndex - direction
    const index = status === 'done' ? (next + seqs.length) % seqs.length : Math.max(0, Math.min(seqs.length - 1, next))
    if (index !== wholeFindIndex || seqs.length === 1) goToWholeFind(seqs[index])
  }
  const findStep = (direction: -1 | 1) => findWholeSession ? stepWholeFind(direction) : stepSearch(direction)
  const findSearching = wholeFind.status === 'waiting' || wholeFind.status === 'searching'
  const findHasMatches = findWholeSession ? wholeFind.seqs.length > 0 : searchMatches.length > 0
  const findCounter = !searchQuery ? '0/0'
    : findWholeSession ? `${wholeFindIndex + 1}/${formatCount(wholeFind.seqs.length)}${findSearching || wholeFind.capped ? '+' : ''}`
    : `${selectedSearchMatch ? Math.max(currentSearchIndex, 0) + 1 : 0}/${searchMatches.length}`
  // Messages the loaded search can't see: pages not loaded yet, or originals behind a
  // CTX-BLOCK, which the views of the current context don't show.
  const findIncomplete = !isFullHistoryLoaded || (historyMode === 'continuous'
    ? !archivePage.loaded || archivePage.hasEarlier || archivePage.hasLater
    : activeMessages.some(message => !!message.__meta?.contextBlock))
  const findNoteText = !findWholeSession ? t('chat.search.loadedOnly')
    : findSearching ? t('chat.search.searchingSession')
    : wholeFind.status === 'error' ? t('chat.search.sessionFailed')
    : wholeFind.status === 'done' ? wholeFind.capped ? t('chat.search.sessionMatchesCapped', { count: formatCount(wholeFind.seqs.length) })
      : wholeFind.seqs.length ? t('chat.search.sessionMatches', { count: wholeFind.seqs.length }) : t('chat.search.sessionNone')
    : t('chat.search.sessionScope')
  const findInput = () => searchInputRef.current?.focus({ preventScroll: true })
  const findNoteAction = !findWholeSession
    ? { label: t('chat.search.wholeSession'), run: () => { recordSearchHistory(searchQuery); setFindWholeSession(true); findInput() } }
    : wholeFind.status === 'error' ? { label: t('common.retry'), run: wholeFind.flush }
    : { label: findSearching ? t('common.cancel') : t('chat.search.loadedScope'), run: () => { setFindWholeSession(false); findInput() } }
  const findNoteButton = mobileUi ? 'fw-button fw-button-ghost min-h-11 shrink-0' : 'fw-button fw-button-secondary fw-button-compact shrink-0'

  // Quotes (D-webui-message-quote): the timeline puts them in the composer; a quote, in the draft
  // or in a sent message, leads back to its source like a global search hit.
  const insertQuoteRef = useRef<InsertQuote>(null)
  const agentFrozen = useAgentFrozen(sessionMissing ? null : ownerAgent)
  const canQuote = !readOnly && !sessionMissing && !agentFrozen
  const insertQuote = useCallback<InsertQuote>((reference, text) => insertQuoteRef.current?.(reference, text), [])
  const [quoteSourceGone, setQuoteSourceGone] = useState(false)
  useEffect(() => { setQuoteSourceGone(false) }, [sessionId])
  useEffect(() => {
    if (!quoteSourceGone) return
    const timer = window.setTimeout(() => setQuoteSourceGone(false), 5000)
    return () => window.clearTimeout(timer)
  }, [quoteSourceGone])
  const openQuoteRef = useRef<(reference: QuoteReference) => void>(() => {})
  openQuoteRef.current = reference => {
    const target = parseQuoteReference(reference)
    if (!target) return
    beginJump()
    setQuoteSourceGone(false)
    const settle = (shown: boolean) => {
      if (shown) return
      if (onOpenHistoryReference) onOpenHistoryReference(viewportSessionId, formatQuoteReference(reference))
      else setQuoteSourceGone(true)
    }
    if (target.kind === 'message') revealMessage(target.start, settle)
    else jump({
      index: messages.findIndex(message => message.__meta?.contextBlock?.id === target.id), flash: true, settle,
      find: timeline => timeline.querySelector(`[data-chat-message-anchor-key^="ctx-block-"][data-chat-message-anchor-key$="-${target.id}"]`),
    })
  }
  const openQuote = useCallback((reference: QuoteReference) => openQuoteRef.current(reference), [])
  const quoteController = useMemo<MessageQuoteController>(() => ({ quote: canQuote ? insertQuote : null, open: openQuote }), [canQuote, insertQuote, openQuote])

  // References in replies: this Session's open like a quote does; other Sessions and Tasks need
  // the App's openers. Simple mode, members and guests keep them as text.
  const linksOffered = workbench && !webUiIdentityMode && !isMember()
  const openReferencedMessage = briefActions?.onOpenMessage
  const openReferencedTask = briefActions?.onOpenTask
  // History's Session record carries no aliases.
  const ownIds = JSON.stringify([sessionId, viewportSessionId, sessionRecord?.id, ...sessionAliases.split('\n')].filter(Boolean))
  const referenceLinks = useMemo<ReferenceLinks | null>(() => {
    if (!linksOffered) return null
    const own = new Set<string>(JSON.parse(ownIds))
    const isOwn = (id: string | null) => id === null || own.has(id)
    return {
      // With both openers every reference links, whichever Session shows it.
      key: openReferencedMessage && openReferencedTask ? 'all' : JSON.stringify([!!openReferencedMessage, !!openReferencedTask, ownIds]),
      accepts: ref => ref.kind === 'task' ? !!openReferencedTask : !!openReferencedMessage || isOwn(ref.sessionId),
      open: ref => {
        if (ref.kind === 'task') openReferencedTask?.(ref.taskId)
        else if (isOwn(ref.sessionId)) openQuote(ref.kind === 'block' ? `B#${ref.block}` : messageQuoteReference(ref.start, ref.end ?? ref.start))
        else openReferencedMessage?.(ref.sessionId!, ref.kind === 'message' ? ref.start : null, formatReference(ref))
      },
    }
  }, [linksOffered, ownIds, openReferencedMessage, openReferencedTask, openQuote])

  useEffect(() => {
    const content = messagesContentRef.current
    const container = messagesContainerRef.current
    if (!content || !container) return

    const syncScrollbarGutter = () => {
      if (container.clientWidth > 0) {
        chatRootRef.current?.style.setProperty('--foxwarm-chat-scrollbar-gutter', `${container.offsetWidth - container.clientWidth}px`)
      }
    }
    syncScrollbarGutter()
    const observer = new ResizeObserver(() => {
      syncScrollbarGutter()
      restoreHeldViewport()
      keepReaderInPlace()
      keepAttachedBottom()
      checkSpace()
      checkTimelineBuffer()
      if (resizeRestoreFrameRef.current !== null) {
        window.cancelAnimationFrame(resizeRestoreFrameRef.current)
      }
      resizeRestoreFrameRef.current = window.requestAnimationFrame(() => {
        resizeRestoreFrameRef.current = null
        const contentResize = pendingContentResizeRef.current
        if (contentResize) {
          restoreHeldViewport()
          // A width-band React commit can resize the Timeline again after this
          // delivery. Keep the pre-resize anchor until a frame has settled;
          // another observer delivery cancels this release and restores again.
          resizeRestoreFrameRef.current = window.requestAnimationFrame(() => {
            resizeRestoreFrameRef.current = null
            if (pendingContentResizeRef.current === contentResize) {
              restoreHeldViewport()
              pendingContentResizeRef.current = null
            }
          })
        }
        // An earlier position is put back only once the reader is still.
        if (isReaderScrolling() || capturedInteractionVersionRef.current !== userInteractionVersionRef.current) return

        const pending = pendingViewportRestoreRef.current
        if (pending) {
          if (pending.interactionVersion === userInteractionVersionRef.current) {
            if (pending.kind === 'state') {
              if (applyViewportState(pending.state)) pendingViewportRestoreRef.current = null
            } else {
              applyViewportAnchorCandidates(pending.anchors)
            }
          }
          return
        }
        if (!space) applyViewportState(currentViewportStateRef.current)
      })
    })
    // A detached virtual reader changes the outer padding in this callback.
    // Observe the rows themselves, even under an unchanged scroll range.
    observer.observe(space && !followingBottom && committedTimelineRef.current || content)
    observer.observe(container)

    return () => {
      observer.disconnect()
      if (resizeRestoreFrameRef.current !== null) {
        window.cancelAnimationFrame(resizeRestoreFrameRef.current)
        resizeRestoreFrameRef.current = null
      }
    }
  }, [space, followingBottom, checkSpace, applyViewportAnchorCandidates, applyViewportState, checkTimelineBuffer, isReaderScrolling, keepAttachedBottom, keepReaderInPlace, restoreHeldViewport])

  useLayoutEffect(() => () => {
    // A mode switch has already changed the rendered source by cleanup time.
    // Save the last owned position, never measure the replacement mode's DOM.
    storeChatViewportState(viewportSessionId, currentViewportStateRef.current, historyMode)
  }, [historyMode, viewportSessionId])

  const handleOpenDebugInfo = useCallback(() => {
    setShowDebugInfo(true)
  }, [])

  const handleCloseDebugInfo = useCallback(() => {
    setShowDebugInfo(false)
  }, [])

  const handleStop = useCallback(() => {
    void sendSessionCommand('/stop')
  }, [sendSessionCommand])

  const handleQueuedMessageAction = useCallback((clientMessageId: string, action: QueuedMessageAction) => {
    void changeQueuedMessage(clientMessageId, action.type === 'remove' ? null : action.delivery)
  }, [changeQueuedMessage])
  const handleRunQueued = useCallback(() => {
    void sendSessionCommand('/dequeue')
  }, [sendSessionCommand])

  const handleCancelCompaction = useCallback(() => { void sendSessionCommand('/stop --compaction') }, [sendSessionCommand])

  const handleContinue = useCallback(() => {
    void sendSessionCommand('/continue')
  }, [sendSessionCommand])

  // Ends the shown retry wait; a wait that already ended is a harmless no-op.
  const handleRetryNow = useCallback(async (waitId: string) => {
    try {
      return (await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/retry-now`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ waitId }) })).ok
    } catch {
      return false
    }
  }, [sessionId])

  const handleCreateStreamingTranscriber = useCallback(async ({
    signal,
    draftText,
    onPartial,
    onFinal,
    onError,
    onDebug,
  }: {
    signal: AbortSignal
    draftText: string
    onPartial: (text: string) => void
    onFinal: (text: string) => void
    onError: (message: string) => void
    onDebug: (message: string) => void
  }): Promise<StreamingAsrSession> => {
    if (signal.aborted) throw new DOMException('Recording cancelled', 'AbortError')
    let recent = activeMessages
    if (conversation) {
      const response = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/history/conversation?asr=1`, { signal })
      if (response.ok) recent = (await response.json()).messages
    }
    const context = buildAsrContext(recent, draftText)

    return await new Promise<StreamingAsrSession>((resolve, reject) => {
      const socket = new WebSocket(getAsrStreamUrl())
      let resolved = false
      let settled = false
      let terminal = false

      const cleanup = () => signal.removeEventListener('abort', cancel)
      const cancel = () => {
        if (terminal) return
        terminal = true
        cleanup()
        onDebug('ws cancel called')
        if (!settled) {
          settled = true
          reject(new DOMException('Recording cancelled', 'AbortError'))
        }
        try {
          socket.close()
        } catch {}
      }

      const fail = (message: string) => {
        if (terminal) return
        terminal = true
        cleanup()
        onError(message)
        if (!settled) {
          settled = true
          if (!resolved) {
            reject(new Error(message))
          }
        }
        try {
          socket.close()
        } catch {}
      }

      signal.addEventListener('abort', cancel, { once: true })
      if (signal.aborted) { cancel(); return }
      socket.binaryType = 'arraybuffer'

      socket.onopen = () => {
        if (terminal) return
        onDebug(`ws open; contextLength=${context.length} language=auto`)
        socket.send(JSON.stringify({
          type: 'start',
          context,
        }))
        onDebug('ws start sent')
      }

      socket.onmessage = (event) => {
        if (terminal) return
        try {
          const payload = JSON.parse(String(event.data))
          if (payload.type === 'ready') {
            onDebug('ws ready received')
            if (resolved) return
            resolved = true
            settled = true
            let chunkCount = 0
            let totalBytes = 0
            resolve({
              sendAudioChunk: (chunk: ArrayBuffer) => {
                if (socket.readyState === WebSocket.OPEN) {
                  socket.send(chunk)
                  chunkCount += 1
                  totalBytes += chunk.byteLength
                  if (chunkCount <= 3 || chunkCount % 20 === 0) {
                    onDebug(`ws chunk sent; count=${chunkCount} bytes=${chunk.byteLength} totalBytes=${totalBytes}`)
                  }
                }
              },
              stop: () => {
                if (socket.readyState === WebSocket.OPEN) {
                  socket.send(JSON.stringify({ type: 'stop' }))
                  onDebug(`ws stop sent; chunkCount=${chunkCount} totalBytes=${totalBytes}`)
                }
              },
              cancel,
            })
            return
          }

          if (payload.type === 'partial') {
            onDebug(`ws partial received; textLength=${typeof payload.text === 'string' ? payload.text.length : 0}`)
            onPartial(typeof payload.text === 'string' ? payload.text : '')
            return
          }

          if (payload.type === 'final') {
            terminal = true
            cleanup()
            onDebug(`ws final received; textLength=${typeof payload.text === 'string' ? payload.text.length : 0}`)
            onFinal(typeof payload.text === 'string' ? payload.text : '')
            try {
              socket.close()
            } catch {}
            return
          }

          if (payload.type === 'error') {
            onDebug(`ws error payload; ${payload.error || 'unknown error'}`)
            fail(payload.error || t('chat.asr.failed'))
          }
        } catch (error) {
          onDebug(`ws invalid payload; ${error instanceof Error ? error.message : 'unknown error'}`)
          fail(error instanceof Error ? error.message : t('chat.asr.invalidResponse'))
        }
      }

      socket.onerror = () => {
        onDebug('ws onerror fired')
        fail(t('chat.asr.connectFailed'))
      }

      socket.onclose = () => {
        cleanup()
        onDebug(`ws closed; resolved=${String(resolved)} settled=${String(settled)} terminal=${String(terminal)}`)
        if (terminal) return
        if (resolved) fail(t('chat.asr.closedBeforeFinal'))
        else {
          terminal = true
          settled = true
          reject(new Error(t('chat.asr.closedBeforeReady')))
        }
      }
    })
  }, [activeMessages, conversation, sessionId, t])

  // Conversation draws the context usage label below the turn scrollbar, in the column the
  // rail reserves on desktop (the rail leaves its slot free), once active history is complete.
  const showConversationUsage = workbench && showTurnRail && !isMobile && isFullHistoryLoaded
  const reportedContext = isExternalRuntime(sessionRecord?.runtime) ? externalContextUsage(sessionRecord?.externalRuntime?.lastResult) : undefined
  // Native usage is measured against the automatic compaction threshold, so 100% is where the
  // Session compacts; the model's context window is shown beside it in the legend.
  const compactThreshold = isExternalRuntime(sessionRecord?.runtime) ? null : sessionRecord?.effectiveCompactThresholdTokens ?? null
  const contextWindow = useMemo(() => {
    if (isExternalRuntime(sessionRecord?.runtime)) return null
    const currentModelKey = sessionRecord?.modelKey
    return modelOptions.find(option => option.key === currentModelKey)?.contextLimit ?? null
  }, [modelOptions, sessionRecord?.modelKey, sessionRecord?.runtime])
  // Saving a new context window for the current model moves its derived threshold, but a model
  // configuration save sends no Session state; read the threshold once when the window changes.
  const thresholdWindowRef = useRef<{ modelKey?: string; window: number | null } | null>(null)
  useEffect(() => {
    const previous = thresholdWindowRef.current
    thresholdWindowRef.current = { modelKey: sessionRecord?.modelKey, window: contextWindow }
    if (webUiIdentityMode || isMember() || !previous || previous.modelKey !== sessionRecord?.modelKey || previous.window === null || contextWindow === null || previous.window === contextWindow) return
    const controller = new AbortController()
    fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/state`, { signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then(data => {
        const threshold = data?.session?.effectiveCompactThresholdTokens
        if (typeof threshold === 'number') mergeConfirmedSettings({ effectiveCompactThresholdTokens: threshold })
      })
      .catch(() => {})
    return () => controller.abort()
  }, [contextWindow, mergeConfirmedSettings, sessionId, sessionRecord?.modelKey, webUiIdentityMode])

  // A send that got no response may still have arrived: once its message is among the loaded
  // rows (active history, the queue or loaded pages of continuous history), it is confirmed.
  const { unconfirmedId } = useSessionSendState(sessionId)
  const unsentArrived = useMemo(() => !!unconfirmedId
    && (tail?.confirmedIds.includes(unconfirmedId) || [activeMessages, queuedMessages, continuousMessages].some(rows => rows.some(message => !message.__meta?.optimistic && getClientMessageId(message) === unconfirmedId))),
  [activeMessages, continuousMessages, queuedMessages, unconfirmedId, tail])
  useEffect(() => { if (unsentArrived && unconfirmedId) confirmDelivered(sessionId, unconfirmedId) }, [sessionId, unconfirmedId, unsentArrived])
  // A send that was in flight when the page went away is settled once history has loaded.
  useEffect(() => {
    if (!historyLoaded) return
    if (conversation && !tail) return
    recoverPendingSend(sessionId, id => !!tail?.confirmedIds.includes(id) || [activeMessages, queuedMessages, continuousMessages].some(rows => rows.some(message => !message.__meta?.optimistic && getClientMessageId(message) === id)))
  }, [activeMessages, continuousMessages, historyLoaded, queuedMessages, sessionId, conversation, tail])
  const turnIncomplete = useMemo(() => !catchingUp && (isExternalRuntime(sessionRecord?.runtime) ? sessionRecord?.externalRuntime?.canContinue === true : tail?.controls.turnIncomplete ?? isSessionTurnIncomplete(activeMessages)), [catchingUp, activeMessages, tail, sessionRecord?.runtime, sessionRecord?.externalRuntime?.canContinue])

  // A request failure reads as one card: its own card carries Retry (Continue), and the status row
  // stays quiet while that card is rendered (it may be folded into a collapsed tool run).
  const lastFailure = getLastSessionFailure(tail ? (tail.controls.lastFailure ? [tail.controls.lastFailure] : []) : archivePage.hasLater ? activeMessages : messages)
  const [failureCardShown, setFailureCardShown] = useState<string | null>(null)
  const showFailureCard = useCallback((noticeId: string) => {
    setFailureCardShown(noticeId)
    return () => setFailureCardShown(current => current === noticeId ? null : current)
  }, [])
  const failureRetryable = displayingLatest && !noControls && canContinueSession({
    runtimeState: sessionRecord?.runtimeState, sessionBusy, loading, pendingSend,
    turnIncomplete: isRuntimeStateInactiveName(sessionRecord?.runtimeState?.state) && turnIncomplete,
  })
  const failureRetry = useMemo((): FailureRetry | null => lastFailure && {
    noticeId: lastFailure.noticeId,
    ...(failureRetryable ? { onRetry: handleContinue } : {}),
    disabled: !!pendingControl,
    onShown: showFailureCard,
  }, [lastFailure?.noticeId, failureRetryable, handleContinue, pendingControl, showFailureCard])

  // Session-owned questions drive the answer dock and the timeline cards.
  const sessionQuestions = useSessionQuestions(sessionId, sessionRecord?.questions)
  // The Session panel's "Show" opens this Chat's dock on its first request.
  const requestDock = sessionQuestions.requestDock
  useEffect(() => readOnly ? undefined : listenSessionDockRequests([sessionId, viewportSessionId], requestDock), [readOnly, sessionId, viewportSessionId, requestDock])
  // A read-only view shows questions and approvals but answers them only from the topic's dock.
  const readOnlyQuestions = useMemo(() => readOnly && sessionQuestions ? { ...sessionQuestions, readOnly: true as const } : null, [readOnly, sessionQuestions])
  // A question set that asks for a secret or for shared windows is answered only in the dock, never by a message.
  const waitedQuestions = sessionQuestions.open.filter(record => sessionQuestions.waitingIds.has(record.id))
  const waitingOnQuestion = sessionRecord?.runtimeState?.state === 'waiting' && sessionRecord.runtimeState.waiting?.waitingFor === 'question'
    && !(waitedQuestions.length > 0 && waitedQuestions.every(record => record.questions.some(question => question.secret || question.desktopAccess)))

  // Committed and queued rows name senders and resolve file links from the same messages.
  const contextMessages = useMemo(() => queuedMessages.length ? [...messages, ...queuedMessages] : messages, [messages, queuedMessages])

  // A member reads image blobs only through a Session's own route, also for rows the realtime
  // connection delivers with the global blob path.
  const outerImageSessionId = useContext(WebUiImageSessionContext)
  const imageSessionId = outerImageSessionId ?? (isMember() ? sessionId : null)

  // Conversation has no bubble for queued events, so one line says what they are. Simple mode keeps its plain sentence.
  const renderQueuedCard = useCallback((message: Message) => <ChatTimeline sessionId={sessionId} messages={[message]} isMobile={isMobile} {...queuedCardView(message)} showUsageBadge={false} showTimeDividers={false} showUserMessageMetadata={showUserMessageMetadata} onOpenCodeFile={onOpenCodeFile} onOpenCodeCommit={onOpenCodeCommit} />,
    [sessionId, isMobile, showUserMessageMetadata, onOpenCodeFile, onOpenCodeCommit])
  const queueState = sessionRecord?.runtimeState?.state
  const turnRunning = queueState ? !isRuntimeStateInactiveName(queueState) && queueState !== 'waiting' : sessionBusy
  const runQueued = noControls || isMember() ? undefined : handleRunQueued

  const processing = displayingLatest && <ProcessingStatus
    key={sessionId}
    sessionBusy={sessionBusy}
    runtimeState={sessionRecord?.runtimeState}
    sessionQueueLength={queueFooterCount}
    turnIncomplete={isRuntimeStateInactiveName(sessionRecord?.runtimeState?.state) && turnIncomplete}
    loading={loading}
    pendingSend={pendingSend}
    pendingControl={pendingControl}
    controlFeedback={controlFeedback}
    failure={lastFailure}
    failureShown={!!lastFailure && failureCardShown === lastFailure.noticeId}
    onCancelCompaction={noControls || isMember() ? undefined : handleCancelCompaction}
    isMobile={isMobile}
    onContinue={noControls ? undefined : handleContinue}
    onRetryNow={noControls ? undefined : handleRetryNow}
    backgroundControl={!webUiIdentityMode && workbench && (sessionRecord?.runningExecs ?? 0) > 0 ? <RunningCommands sessionId={sessionId} count={sessionRecord!.runningExecs!} /> : undefined}
    busyStartedAt={sessionRecord?.busyStartedAt}
    onAskForResults={plainPresentation && !noControls ? askForResults : undefined}
  />
  const insideQueue = conversation && queuedRows.length > 0

  const renderQueuedFooter = (alignment: 'left' | 'right') => <QueuedMessageStatus
    count={queueFooterCount}
    disabled={!!pendingControl || !!sessionRecord?.runtimeState?.stopping}
    alignment={alignment}
    isMobile={isMobile}
    onRunQueued={runQueued}
  />

  return (
    <WebUiImageSessionContext.Provider value={imageSessionId}>
    <SessionQuestionsContext.Provider value={readOnlyQuestions ?? sessionQuestions}>
    <QuestionCardRevealContext.Provider value={questionCards}>
    <ReviewBlockContext.Provider value={reviewBlock}>
    <MessageQuoteContext.Provider value={quoteController}>
    <ReferenceLinksContext.Provider value={referenceLinks}>
    <div ref={chatRootRef} data-chat-session-id={sessionId} data-chat-surface={workbench ? undefined : surface} style={readOnly ? { ['--chat-composer-offset' as string]: '3rem' } : undefined} data-mobile-chat-ui={mobileUi || undefined} data-chat-connection-state={connectionState} data-compact-composer={compactComposer ? "true" : undefined} className="foxwarm-chat-root relative flex h-full flex-col overflow-hidden">
      {searchOpen && <style>{`::highlight(${searchHighlightName}) { background-color: #facc15; color: #171717; }`}</style>}
      {workbench && <ContentHeader
        icon={<MessageSquareText className="h-5 w-5" />}
        title={sessionDisplayName || sessionDisplayTitle(sessionRecord ?? { id: sessionId })}
        compact={mobileUi}
        subtitle={webUiIdentityMode || mobileUi ? null : (
          <ChatHeaderSubtitle sessionId={sessionId} cwd={sessionRecord?.cwd || memberNode?.cwd} nodeId={sessionRecord?.currentNode} parent={headerParent} nodeLaunch={headerLaunch}
            // Editor workspaces and external runtimes keep the directory their runtime was given.
            onChangeCwd={isMember() || noControls || !sessionRecord || isExternalRuntime(sessionRecord.runtime) || sessionRecord.currentNode?.startsWith('acp-workspace/') ? undefined : updateSessionCwd} />
        )}
        onBack={isMobile ? onBack : undefined}
        sticky
        below={searchOpen ? (
          <div role="search" className="min-w-0" data-chat-search>
          <div className="flex min-w-0 items-center gap-2">
            <input
              ref={searchInputRef}
              value={searchQuery}
              onChange={event => {
                setSearchQuery(event.target.value)
                searchHistoryIndexRef.current = null
                searchHistoryDraftRef.current = ''
              }}
              onKeyDown={event => {
                if (event.key === 'Escape') { event.preventDefault(); closeSearch() }
                if (event.key === 'Enter') {
                  event.preventDefault()
                  recordSearchHistory(searchQuery)
                  searchHistoryIndexRef.current = null
                  searchHistoryDraftRef.current = ''
                  // Enter runs a query still waiting for a pause in typing.
                  if (wholeFind.status === 'waiting') wholeFind.flush()
                  else findStep(event.shiftKey ? -1 : 1)
                }
                if (!event.nativeEvent.isComposing && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
                  if (navigateSearchHistory(event.key === 'ArrowUp' ? -1 : 1)) event.preventDefault()
                }
              }}
              type="search"
              aria-label={t('chat.search.label')}
              placeholder={t('chat.search.label')}
              className="min-w-0 flex-1 rounded-md border border-fw-border bg-fw-surface px-3 py-1.5 text-sm text-fw-text-strong focus:outline-fw-accent dark:border-fw-border-strong"
            />
            <span aria-live="polite" className="shrink-0 text-xs text-fw-text-muted tabular-nums" data-chat-search-count>{findCounter}</span>
            <button type="button" onClick={() => findStep(-1)} disabled={!findHasMatches} aria-label={t('chat.search.previous')} data-tooltip className="rounded p-1.5 text-fw-text-muted hover:bg-fw-hover disabled:opacity-40"><ChevronUp size={16} /></button>
            <button type="button" onClick={() => findStep(1)} disabled={!findHasMatches} aria-label={t('chat.search.next')} data-tooltip className="rounded p-1.5 text-fw-text-muted hover:bg-fw-hover disabled:opacity-40"><ChevronDown size={16} /></button>
            <button type="button" onClick={closeSearch} aria-label={t('chat.search.close')} data-tooltip className="rounded p-1.5 text-fw-text-muted hover:bg-fw-hover"><X size={16} /></button>
          </div>
          {(findWholeSession || findIncomplete) && <div className={`text-fw-small text-fw-text-muted ${mobileUi ? 'mt-2 rounded-fw-md border border-fw-border bg-fw-surface pl-3 pr-1' : 'mt-2 space-y-2 pl-1'}`}>
            <div className="flex min-w-0 items-center justify-between gap-3" data-chat-search-note>
              <span role="status" className="min-w-0">{findNoteText}</span>
              <button type="button" onClick={findNoteAction.run} className={findNoteButton}>{findNoteAction.label}</button>
            </div>
            {findWholeSession && wholeFindHidden && <div className={`flex min-w-0 items-center justify-between gap-3 ${mobileUi ? 'min-h-11 border-t border-fw-border' : ''}`} data-chat-search-hidden>
              <span role="status" className="min-w-0">{t('chat.search.notInView')}</span>
              {onOpenHistoryReference && <button type="button" onClick={() => onOpenHistoryReference(viewportSessionId, `msg#${wholeFindSeq}`)} className={findNoteButton}>{t('chat.search.openInSearch')}</button>}
            </div>}
          </div>}
          </div>
        ) : undefined}
        actions={webUiIdentityMode ? showBrief && <button type="button" data-guest-brief onClick={showBrief} className="fw-button fw-button-compact">
          <NotebookText size={15} />{t('sessionPanel.brief')}{briefUnread && <span className="h-2 w-2 rounded-full bg-fw-accent"><span className="sr-only">{t('sessionPanel.brief.unread')}</span></span>}
        </button> : (
          <>
            {mobileUi && onNewSession && <button type="button" aria-label={t('chat.header.newSessionLabel')} data-tooltip={t('chat.header.newSession')} disabled={creatingSession}
              onClick={async () => { if (creatingSession) return; setCreatingSession(true); try { await onNewSession() } finally { setCreatingSession(false) } }}
              className="inline-flex h-10 w-10 items-center justify-center rounded-full text-fw-text-strong hover:bg-fw-hover disabled:opacity-50"><SquarePen size={20} /></button>}
            {/* Code opens from the working directory's menu in the subtitle; the header switches the timeline view,
                and below the sm band the Session options panel does instead. */}
            {!mobileUi && <div className="foxwarm-chat-sm-up"><TimelineViewSwitch view={timelineView} onChange={onTimelineViewChange} size={belowTabStrip ? 'compact' : 'default'} /></div>}
            {!mobileUi && onOpenTerminal && (
              <button
                onClick={onOpenTerminal}
                className="inline-flex items-center gap-1 rounded-lg border border-fw-border px-3 py-2 text-sm text-fw-text hover:bg-fw-hover dark:border-fw-border-strong dark:text-fw-text-strong dark:hover:bg-fw-hover"
                aria-label={t('chat.header.terminal')} data-tooltip
              >
                <SquareTerminal className="h-4 w-4" />
                <span className="foxwarm-chat-md-label">{t('chat.header.terminal')}</span>
              </button>
            )}
            <SessionUiSettingsMenu
              mobile={mobileUi}
              prewarm={!noControls && sessionRecord?.effectiveCompactPrewarm && !isExternalRuntime(sessionRecord.runtime) ? {
                value: sessionRecord.compactPrewarm ?? null, effective: sessionRecord.effectiveCompactPrewarm,
                background: sessionRecord.asyncCompact !== false, change: updateCompactPrewarm,
              } : undefined}
              session={sessionRecord ? { id: sessionRecord.id, agent: sessionRecord.agent, aliases: sessionRecord.aliases, displayName: sessionDisplayName || sessionRecord.displayName } : undefined}
              onFind={trigger => { searchReturnFocusRef.current = trigger; activateSearch() }}
              onOpenCode={memberNode?.target.services['vscode-fs'] ? () => headerLaunch?.onOpenCode(memberNode.target.id, memberNode.cwd) : onOpenCode}
              onOpenTerminal={memberNode?.target.services['vscode-pty'] ? () => headerLaunch?.onOpenTerminal(memberNode.target.id, memberNode.cwd) : onOpenTerminal}
              sendKeyMode={sendKeyMode}
              onSendKeyModeChange={onSendKeyModeChange}
              timelineView={timelineView}
              onTimelineViewChange={onTimelineViewChange}
              showUsageBadge={showUsageBadge}
              onShowUsageBadgeChange={onShowUsageBadgeChange}
              showInterAgentMessages={showInterAgentMessages}
              onShowInterAgentMessagesChange={onShowInterAgentMessagesChange}
              showCommentary={showCommentary}
              onShowCommentaryChange={onShowCommentaryChange}
              fullWidth={fullWidth}
              onFullWidthChange={onFullWidthChange}
              showUserMessageMetadata={showUserMessageMetadata}
              onShowUserMessageMetadataChange={onShowUserMessageMetadataChange}
              onOpenDebugInfo={isMember() ? undefined : handleOpenDebugInfo}
              sessionPanelOpen={!!panelMode}
              onToggleSessionPanel={panelEnabled ? togglePanel : undefined}
              onOpenBrief={showBrief} briefUnread={briefUnread}
            />
            {panelEnabled && <button type="button" ref={panelToggleRef} data-session-panel-toggle aria-pressed={!!panelMode} onClick={togglePanel}
              {...tooltip({ name: t(panelMode ? 'sessionPanel.hide' : 'sessionPanel.show'), keys: workbenchShortcutLabel('toggle-session-panel') })}
              data-tooltip-detail={!panelMode && briefUnread ? t('sessionPanel.brief.unread') : undefined}
              aria-label={t(panelMode ? 'sessionPanel.hide' : briefUnread ? 'sessionPanel.showBrief' : 'sessionPanel.show')}
              className={`relative rounded-lg ${belowTabStrip ? 'p-1.5' : 'p-2'} transition-colors duration-fw ${panelMode ? 'bg-fw-accent-surface text-fw-accent' : 'text-fw-text hover:bg-fw-hover hover:text-fw-text-strong'}`}>
              <PanelRight size={20} aria-hidden="true" />
              {!panelMode && briefUnread && <span data-session-panel-brief-dot aria-hidden="true" className="pointer-events-none absolute right-1.5 top-1.5 h-2 w-2 rounded-full border border-fw-surface bg-fw-accent" />}
            </button>}
          </>
        )}
      />}

      {briefOpen && <BriefReader key={`brief:${briefId}`} id={briefId} stamp={sessionRecord?.brief} title={sessionDisplayName || sessionDisplayTitle(sessionRecord ?? { id: sessionId })}
        onClose={() => setBriefOpen(false)} currentNode={sessionRecord?.currentNode} cwd={sessionRecord?.cwd}
        onOpenMessage={briefActions?.onOpenMessage && ((...args) => { setBriefOpen(false); briefActions.onOpenMessage!(...args) })}
        onOpenTask={briefActions?.onOpenTask && (id => { setBriefOpen(false); briefActions.onOpenTask!(id) })}
        onOpenCodeFile={briefActions?.onOpenCodeFile && ((...args) => { setBriefOpen(false); briefActions.onOpenCodeFile!(...args) })}
        onOpenCodeCommit={onOpenCodeCommit && (async target => { await onOpenCodeCommit(target); setBriefOpen(false) })} />}
      <SessionPanelLayout enabled={panelEnabled} mode={panelMode} toggleRef={panelToggleRef} conversationRef={conversationRef}
        onDocksChange={changePanelDocks} onCloseFloating={closeFloatingPanel} beforeResize={holdViewportForResize} afterResize={settlePanelResize}
        panel={panelMode && sessionPanel && briefActions && <SessionPanel key={viewportSessionId} sessionId={viewportSessionId}
          title={sessionDisplayName || sessionDisplayTitle(sessionRecord ?? { id: sessionId })} currentNode={sessionRecord?.currentNode} agent={sessionRecord?.agent}
          brief={sessionRecord && (sessionRecord.brief ?? null)} cwd={sessionRecord?.cwd} actions={briefActions} sendKeyMode={sendKeyMode}
          onOpenSession={sessionPanel.onOpenSession} resolveSession={sessionPanel.resolveSession} onRevealChat={closeFloatingPanel} />}>
      {!webUiIdentityMode && !isMember() && workbench && <SessionReviewBar key={viewportSessionId} sessionId={viewportSessionId} agent={ownerAgent} />}

      {!webUiIdentityMode && workbench && sessionRecord?.archived && <ArchivedSessionBar key={`archived:${sessionRecord.id}`} sessionId={sessionRecord.id} />}

      {!sessionMissing && connectionState !== 'connected' && (
        <div data-chat-connection-status className={`sticky top-0 z-20 px-4 py-2 text-sm ${
          connectionState === 'connecting' ? 'bg-fw-warning-surface dark:bg-fw-warning-surface-strong/20 text-fw-warning dark:text-fw-warning' :
          connectionState === 'reconnecting' ? 'bg-fw-warning-surface dark:bg-fw-warning-surface-strong/20 text-fw-warning dark:text-fw-warning' :
          'bg-fw-danger-surface dark:bg-fw-danger-surface-strong/20 text-fw-danger dark:text-fw-danger'
        }`}>
          {stateUnavailableReason !== null && connectionState !== 'disconnected' ? (
            <>
              <span>{t('chat.connection.stateUnavailable')}</span>
              {stateUnavailableReason && <span data-chat-state-unavailable-reason className="ml-2 opacity-80">{stateUnavailableReason}</span>}
            </>
          ) : (
            <>
              {connectionState === 'connecting' && t('chat.connection.connecting')}
              {connectionState === 'reconnecting' && t('chat.connection.reconnecting')}
              {connectionState === 'disconnected' && t('chat.connection.disconnected')}
            </>
          )}
        </div>
      )}

      <div className="foxwarm-chat-message-region relative min-h-0 flex-1">
        {/* A new Session's starting hint, a little above the middle of the space over the composer. */}
        {workbench && !noControls && historyLoaded && !sessionMissing && !sessionBusy && !pendingSend && (tail?.controls.isEmpty ?? activeMessages.length === 0) && messages.length === 0 && queuedMessages.length === 0 && (
          <div data-chat-empty className="pointer-events-none absolute inset-x-0 top-0 flex items-center justify-center px-6 pb-[10%] text-center text-fw-ui text-fw-text-muted" style={{ bottom: 'var(--chat-composer-offset, 224px)' }}>
            {isMobile ? t('chat.empty.mobile') : t('chat.empty.desktop')}
          </div>
        )}
        <div
          id={chatMessageContainerId}
          ref={messagesContainerRef}
          tabIndex={space ? -1 : undefined}
          data-show-system-scrollbar={showScrollbar}
          data-show-context-minimap={showMinimap || showTurnRail}
          data-turn-rail={showTurnRail || undefined}
          className="foxwarm-chat-messages foxwarm-content-gutter h-full overflow-x-hidden overflow-y-auto py-4"
          style={{ overflowAnchor: 'none' }}
        >
          {showTurnRail && (!!railTurnsShown?.length || showConversationUsage) && (
            <div className="foxwarm-context-scrollbar-overlay">
              {railTurnsShown && railTurnsShown.length > 0 && <ConversationTurnRail
                turns={railTurnsShown!}
                hasEarlier={conversationTurns.hasEarlier}
                onNeedEarlier={conversationTurns.loadEarlier}
                range={turnRailRange}
                containerRef={messagesContainerRef}
                timelineRef={committedTimelineRef}
                following={followingBottom && displayingLatest}
                atLatest={displayingLatest}
                onNavigate={handleTurnNavigate}
              />}
              {showConversationUsage && (
                <div className="foxwarm-context-usage-slot">
                  <ActiveContextUsageLabel context={tail?.context} compactThreshold={compactThreshold} contextWindow={contextWindow} reportedContext={reportedContext} memorySize={webUiIdentityMode ? null : memorySize} />
                </div>
              )}
            </div>
          )}
          {!isMobile && showMinimap && (
            <div className="foxwarm-context-scrollbar-overlay">
              <ContextScrollbar
                settings={contextScrollbarSettings}
                messages={messages}
                contextMessages={activeMessages}
                persistentMemorySnapshot={snapshotSystemMessage}
                memorySize={webUiIdentityMode ? null : memorySize}
                compactThreshold={compactThreshold}
                contextWindow={contextWindow}
                reportedContext={reportedContext}
                historyComplete={isFullHistoryLoaded}
                containerId={chatMessageContainerId}
                containerRef={messagesContainerRef}
                timelineRef={committedTimelineRef}
                onNavigate={handleContextScrollbarNavigate}
              />
            </div>
          )}
          <div ref={messagesContentRef} data-full-width={fullWidth} className="foxwarm-chat-messages-content foxwarm-chat-column">
            {historyMode === 'active' && hiddenMessageCount > 0 && !showFullTimeline && (
              <div className="mb-3 rounded-lg border border-fw-border bg-fw-surface/80 px-3 py-2 text-xs text-fw-text-muted shadow-sm dark:border-fw-border dark:bg-fw-surface/80 dark:text-fw-text">
                {t('chat.history.showingLatest', { visible: visibleMessages.length, count: hiddenMessageCount })}
              </div>
            )}
            {earlierHistoryError && (!isFullHistoryLoaded || historyMode === 'continuous') && (
              <div className="mb-3 flex items-center justify-between gap-3 rounded-lg border border-fw-border bg-fw-surface/80 px-3 py-2 text-xs text-fw-text-muted shadow-sm dark:border-fw-border dark:bg-fw-surface/80 dark:text-fw-text">
                <span>{t('chat.history.earlierFailed')}</span>
                <button
                  type="button"
                  className="font-medium text-fw-accent hover:underline"
                  onClick={() => {
                    void retryEarlierHistory()
                  }}
                >
                  {t('common.retry')}
                </button>
              </div>
            )}
            {!sessionMissing && historyMode === 'continuous' && <div className={`mb-3 flex items-center justify-between gap-3 text-xs text-fw-text-muted ${conversation ? 'h-4' : ''}`} data-continuous-history>
              <span>{archivePage.loading && archivePage.direction !== 'latest' || !continuousHistoryReady && !earlierHistoryError && !archivePage.error ? t('chat.history.loading') : archivePage.error ? t('chat.history.failed') : archivePage.hasEarlier || continuousWindowStart > 0 ? t('chat.history.scrollUp') : ''}</span>
              {(archivePage.error || archivePage.hasEarlier) && <button type="button" disabled={archivePage.loading} className="text-fw-accent hover:underline" onClick={() => {
                const state = captureCurrentViewportState()
                const interactionVersion = userInteractionVersionRef.current
                const direction = archivePage.error ? archivePage.direction : archivePage.loaded ? 'earlier' : 'initial'
                if (direction === 'earlier') { void loadEarlierArchivePage(); return }
                if (direction === 'later' && archivePage.hasLater) { showNewerHistory(); return }
                if (direction === 'latest') { handleBottomNavigation(); return }
                void loadArchivePage(direction).then(rows => {
                  if (interactionVersion !== userInteractionVersionRef.current) return
                  if (state) pendingViewportRestoreRef.current = { kind: 'state', state, interactionVersion }
                  if (rows.length && direction !== 'later') {
                    setContinuousWindowKey(getMessageStableKey(rows[0], 0))
                    setTimelineWindow({ key: getMessageStableKey(rows[0], 0), before: 0 })
                  }
                })
              }}>{archivePage.error ? t('common.retry') : t('chat.history.loadEarlier')}</button>}
            </div>}
            <HistoryCommit revision={historyRevision} beforeCommit={captureHistoryCommit}>
            <div ref={committedTimelineRef} data-chat-timeline="committed" className="min-w-0 max-w-full">
              <ThreadCardHeightContext.Provider value={cardHeightContext}>
                <OpenModelSettingsContext.Provider value={noControls ? null : onOpenModelSettings ?? null}>
                <FailureRetryContext.Provider value={failureRetry}>
                <ToolCallActivityContext.Provider value={!displayingLatest ? NO_RUNNING_TOOL_CALLS : toolCallActivity ?? (sessionRecord?.runtimeState?.perCallToolActivity ? NO_RUNNING_TOOL_CALLS : undefined)}>
                <ToolScriptProgressContext.Provider value={toolScriptProgress}>
                <SentVersionContext.Provider value={sentVersion}>
                  <ConnectionCardContext.Provider value={connectionCard}><ExecLinkContext.Provider value={execLinkController}><QueuedMessageActionsContext.Provider value={noControls ? null : handleQueuedMessageAction}><ChatTimeline sessionId={sessionId} onExpandedLive={conversation && !plainPresentation ? setExpandedLive : undefined} historyMessages={messages} contextMessages={contextMessages} runtimeState={displayingLatest ? sessionRecord?.runtimeState : undefined} busyStartedAt={displayingLatest ? sessionRecord?.busyStartedAt : undefined} isRunningTool={displayingLatest && sessionRecord?.runtimeState?.state === 'running-tool'} messages={timelineMessages} isMobile={isMobile} timelineView={timelineView} showInterAgentMessages={showInterAgentMessages} showCommentary={showCommentary} showUsageBadge={showUsageBadge} showUserMessageMetadata={showUserMessageMetadata} onOpenCodeFile={onOpenCodeFile} onOpenCodeCommit={onOpenCodeCommit} searchTarget={searchOpen && selectedSearchMatch?.id === searchMatchId ? selectedSearchMatch : execTarget} beforeQueue={insideQueue ? processing : undefined} renderMessageFooter={displayingLatest && queueFooterCount > 0 && (conversation ? !queuedEvents.length : !queuedMessages.length) ? renderQueuedFooter : undefined} liveTiming={!pendingSend} renderWindow={timelineWindow} renderWindowState={timelineWindowStateRef} /></QueuedMessageActionsContext.Provider></ExecLinkContext.Provider></ConnectionCardContext.Provider>
                </SentVersionContext.Provider>
                </ToolScriptProgressContext.Provider>
                </ToolCallActivityContext.Provider>
                </FailureRetryContext.Provider>
                </OpenModelSettingsContext.Provider>
              </ThreadCardHeightContext.Provider>
            </div>
            </HistoryCommit>
            {historyMode === 'continuous' && (archivePage.hasLater || windowedHistory && continuousWindowEnd < messages.length) && (
              <button data-load-newer type="button" disabled={archivePage.loading} className="my-3 text-xs text-fw-accent hover:underline" onClick={event => {
                // A focused button can be activated again after the previous page pushed it
                // offscreen. Protect the reader at this page edge, not the previous one.
                event.currentTarget.scrollIntoView({ block: 'nearest' })
                showNewerHistory()
              }}>{t('chat.history.loadNewer')}</button>
            )}
            {conversation && displayingLatest && archivePage.error && archivePage.direction === 'latest' && <div role="alert" className="text-xs text-fw-warning">
              {t('chat.history.failed')} <button type="button" className="text-fw-accent hover:underline" onClick={() => void loadArchivePage('latest')}>{t('common.retry')}</button>
            </div>}
            {!insideQueue && processing}
            {displayingLatest && (conversation ? queuedEvents.length : queuedMessages.length) > 0 && (
              <div className="foxwarm-queued-preview min-w-0 max-w-full" data-queued-preview="true" aria-label={t('chat.queued.label')}>
                <ThreadCardHeightContext.Provider value={cardHeightContext}><ExecLinkContext.Provider value={execLinkController}><QueuedMessageActionsContext.Provider value={noControls ? null : handleQueuedMessageAction}>{!conversation && <ChatTimeline sessionId={sessionId} contextMessages={contextMessages} messages={queuedRows} isMobile={isMobile} timelineView={timelineView} showInterAgentMessages={showInterAgentMessages} showCommentary={showCommentary} showUsageBadge={false} showTimeDividers={false} showUserMessageMetadata={showUserMessageMetadata} onOpenCodeFile={onOpenCodeFile} onOpenCodeCommit={onOpenCodeCommit} renderMessageFooter={queueFooterCount > 0 && !queuedEvents.length ? renderQueuedFooter : undefined} />}
                {queuedEvents.length > 0 && queueFooterCount > 0 && <QueuedEvents messages={queuedEvents} total={queuedMessages.length + queuedOmitted} omitted={queuedOmitted} running={turnRunning} isMobile={isMobile} disabled={!!pendingControl || !!sessionRecord?.runtimeState?.stopping} onRunQueued={runQueued} renderCard={renderQueuedCard} />}
                </QueuedMessageActionsContext.Provider></ExecLinkContext.Provider></ThreadCardHeightContext.Provider>
              </div>
            )}
            <div aria-hidden="true" data-chat-composer-spacer style={{ height: 'calc(var(--chat-composer-offset, 224px) - 2.5rem)' }} />
          </div>
        </div>
        <div className="foxwarm-display-effect-overlay" aria-hidden="true" />
        {quoteSourceGone && <div role="status" data-quote-source-gone className="fw-popover absolute left-1/2 z-20 w-max max-w-[calc(100%-2rem)] -translate-x-1/2 px-3 py-2 text-fw-control" style={{ bottom: 'calc(var(--chat-composer-offset, 224px) + 0.5rem)' }}>{t('chat.quote.gone')}</div>}
        {/* Neutral floating buttons: they sit over messages and cards, so they don't compete with them. */}
        {showScrollTopButton && (!mobileUi || headingUp) && (
          <button
            onClick={scrollToTop}
            data-chat-scroll-button="top"
            className="absolute right-4 top-4 z-20 flex h-9 w-9 items-center justify-center rounded-full border border-fw-border bg-fw-surface-raised text-fw-text shadow-fw-float transition-colors duration-fw hover:bg-fw-hover hover:text-fw-text-strong"
            aria-label={t('chat.scrollTop')} data-tooltip
            style={mobileUi ? {top: 'calc(var(--chat-mobile-header-height, 60px) + 1rem)'} : undefined}
          >
            <svg className="h-[18px] w-[18px]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 10l7-7m0 0l7 7m-7-7v18" />
            </svg>
          </button>
        )}

        {(!followingBottom || historyMode === 'continuous' && archivePage.hasLater) && (
          <button
            onClick={handleBottomNavigation}
            data-chat-scroll-button="bottom"
            className="absolute bottom-4 right-4 z-20 flex h-9 w-9 items-center justify-center rounded-full border border-fw-border bg-fw-surface-raised text-fw-text shadow-fw-float transition-colors duration-fw hover:bg-fw-hover hover:text-fw-text-strong"
            style={{ bottom: 'calc(var(--chat-composer-offset, 224px) + 1rem)' }}
            aria-label={t('chat.scrollBottom')} data-tooltip
          >
            <svg className="h-[18px] w-[18px]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 14l-7 7m0 0l-7-7m7 7V3" />
            </svg>
          </button>
        )}
      </div>

      {!readOnly && <ChatComposer
        ownerAgent={ownerAgent}
        simple={surface === 'simple'}
        compactModelSelector={compactModelSelector}
        compactNodePicker={compactNodePicker}
        sessionId={sessionId}
        sessionRuntime={sessionRecord?.runtime}
        externalRuntimeLabel={externalRuntimeLabel(sessionRecord)}
        externalRuntime={sessionRecord?.externalRuntime}
        onChangeAcpSelection={changeAcpSelection}
        webUiIdentityMode={webUiIdentityMode}
        currentNode={sessionRecord?.currentNode}
        onChangeNode={isMember() ? undefined : updateSessionNode}
        sessionMissing={sessionMissing}
        loading={loading}
        stopPending={pendingControl === 'stop' || !!sessionRecord?.runtimeState?.stopping}
        sessionRunning={isSessionTurnActive({runtimeState: sessionRecord?.runtimeState, busy: sessionBusy}) || !!sessionRecord?.runtimeState?.processing}
        onStop={webUiIdentityMode ? undefined : handleStop}
        asrAvailable={asrAvailable}
        modelOptions={modelOptions}
        modelDefaults={modelCatalog ?? undefined}
        currentModelKey={sessionRecord?.modelKey}
        sessionModel={sessionRecord?.model || null}
        defaultModelKey={sessionRecord?.defaultModelKey}
        childModelDefault={sessionRecord?.childModelDefault || null}
        childModelPolicySource={sessionRecord?.childModelPolicySource}
        childPolicyChain={sessionRecord?.childPolicyChain}
        effectiveChildModelKey={sessionRecord?.effectiveChildModelKey}
        effort={sessionRecord?.effort || null}
        effectiveEffort={sessionRecord?.effectiveEffort}
        effortAllowed={sessionRecord?.effortAllowed || []}
        effortDefault={sessionRecord?.effortDefault || null}
        childEffortDefault={sessionRecord?.childEffortDefault || null}
        effectiveChildEffort={sessionRecord?.effectiveChildEffort}
        childEffortAllowed={sessionRecord?.childEffortAllowed || []}
        childModelEffortDefault={sessionRecord?.childModelEffortDefault || null}
        modelBusy={modelBusy}
        modelError={modelError}
        onChangeModel={updateSessionModel}
        onChangeChildModel={updateChildModel}
        onChangeEffort={updateSessionEffort}
        onChangeChildEffort={updateChildEffort}
        onRefreshModels={refreshModelOptions}
        modelsRefreshing={modelsRefreshing}
        onOpenModelSettings={onOpenModelSettings || (() => {})}
        sendKeyMode={sendKeyMode}
        onHeightChange={handleComposerHeightChange}
        onSend={sendFromComposer}
        insertQuoteRef={insertQuoteRef}
        onOpenQuote={openQuote}
        sendDeliveryChoices={!webUiIdentityMode && workbench}
        onCreateStreamingTranscriber={handleCreateStreamingTranscriber}
        aboveInput={aboveInput ?? <QuestionDock isMobile={isMobile} sendKeyMode={sendKeyMode} />}
        answersQuestion={waitingOnQuestion}
      />}
      </SessionPanelLayout>

      {!webUiIdentityMode && showDebugInfo && (
        <SessionDebugModal
          source={{
            sessionId,
            sessionDisplayName,
            sessionRecord,
            messages: activeMessages,
            connectionState,
            reconnectCountdown,
            sessionMissing,
            sessionBusy,
            sessionQueueLength,
            queuedPreviewCount: queuedMessages.length,
            timelineView,
            showUsageBadge,
            showUserMessageMetadata,
            sendKeyMode,
            loading,
            asrAvailable,
            modelBusy,
            streamingAssistantDraft,
          }}
          onClose={handleCloseDebugInfo}
        />
      )}
      {canQuote && <TimelineSelectionBar containerRef={messagesContainerRef} composerRootRef={chatRootRef} resetKey={sessionId} onQuote={insertQuote} />}
    </div>
    </ReferenceLinksContext.Provider>
    </MessageQuoteContext.Provider>
    </ReviewBlockContext.Provider>
    </QuestionCardRevealContext.Provider>
    </SessionQuestionsContext.Provider>
    </WebUiImageSessionContext.Provider>
  )
})

export default Chat
