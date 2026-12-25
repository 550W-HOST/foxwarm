import { isMember } from '../memberAccess'
import type { AcpField, ExternalRuntime, SessionRuntimeKind } from '../agentCreation'
import { isKnownCommand } from '../commandIngress'
import { isHeldDelivery, type SendDelivery } from '../sendDelivery'
import { applyToolCallActivity, type ToolCallActivity, type ToolCallActivityEvent } from '../toolCallActivity'
import type { SessionQuestionsProjection } from '../sessionQuestions'
import { CHAT_BOOTSTRAP_TAIL_LENGTH, peekPreparedChatHistory, peekPreparedChatArchive, discardPreparedChatHistory } from '../preparedChatHistory'
import { createLocalSessionNotice } from '../sessionNotices'
import { getSessionControlAction, parseSessionControlFeedback, type SessionControlAction, type SessionControlFeedback } from '../../../shared/src/sessionControlFeedback'
import {
  CONTINUOUS_HISTORY_WINDOW_SIZE, extendArchiveHistory, extendChatHistory, getContinuousContextDemand,
  getContinuousContextDemandKey, isRawHistoryMessage, mergeContinuousHistory, pageChatHistory, projectContinuousHistory,
  resolveContinuousContextRanges, type ChatHistoryWindow, type ContinuousContextDemand, type ContinuousContextRange, type Following, type HistoryMode, type ReaderRange,
} from '../continuousHistory'
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { API_BASE_PATH } from '../config'
import type { Message, MessagePart, SessionStreamEvent, ToolScriptSubCall } from './chatShared'
import type { ChildPolicyChainEntry } from './childModelState'
import { applyModelStreamEvent, applyModelStreamSnapshot, reconcileCommittedModelDraft, shouldClearDraftAfterHistory, type StreamingAssistantDraft } from '../streamingAssistantDraft'
import { isSessionTurnActive, type SessionRuntimeState } from '../sessionRuntimeState'
import { shouldAppendOptimisticMessage } from '../utils/chatOptimistic'
import { buildReferencedAttachmentParts } from '../attachmentRefs'
import { MessageSendError, createPreviewImages, isImageInput, postReferencedMessage, toLegacyUploadedFiles, uploadReferencedFiles } from '../attachmentSend'
import { findOwnAuthor } from './ownMessage'
import { classifySendError, type SendResult } from '../sendFailure'
import { notifyAgentsChanged } from '../agentTransfers'
import { createLatestRequestGate } from '../modelOptionsLoader'
import { SESSION_STATE_UNAVAILABLE, webUiRealtime } from '../realtime'
import {
  advanceHistorySeqFrontier,
  buildOptimisticUserMessage,
  countCommittedHistoryMessages,
  decideHistoryReconciliation,
  getClientMessageId,
  getLatestCommittedMessageSeq,
  hasStableHistoryIdentity,
  mergeHistoryMessages,
  mergeHistorySnapshot,
  projectPendingSendQueue,
  reconcileHistoryMessage,
} from '../chatHistoryState'
import { t } from '../i18n/core'
import { forgetSessionSends, newClientMessageId, noteConnectionRestored } from '../composerSubmissions'

const HISTORY_BOOTSTRAP_TAIL_LENGTH = CHAT_BOOTSTRAP_TAIL_LENGTH
// 'around' replaces the loaded pages with two pages surrounding a chosen seq (a turn jump).
type ArchivePageDirection = 'initial' | 'earlier' | 'later' | 'latest' | 'around'

type ChatSessionRecord = {
  brief?: import('../sessionBrief').BriefStamp
  id: string
  agent?: string
  messageCount?: number
  latestMessageSeq?: number
  historyVersion?: number
  lastMessageTime?: number
  parentSessionId?: string | null
  childSessions?: string[]
  aliases?: string[]
  busy?: boolean
  busyStartedAt?: number | null
  queueLength?: number
  runtimeState?: SessionRuntimeState
  /** Background commands still tracked for this Session. */
  runningExecs?: number
  runtime?: SessionRuntimeKind
  /** Configured ACP runtime name of an `acp` Session. */
  runtimeName?: string
  externalRuntime?: ExternalRuntime
  displayName?: string | null
  archived?: boolean
  currentNode?: string | null
  cwd?: string | null
  model?: string | null
  modelKey?: string
  defaultModelKey?: string
  childModelDefault?: string | null
  childModelPolicySource?: 'explicit' | 'global' | 'follow-parent'
  childPolicyChain?: ChildPolicyChainEntry[]
  effectiveChildModelKey?: string
  effort?: string | null
  effectiveEffort?: string
  compactPrewarm?: 'off' | 'busy' | 'always' | null
  effectiveCompactPrewarm?: 'off' | 'busy' | 'always'
  asyncCompact?: boolean
  effortAllowed?: string[]
  effortDefault?: string | null
  childEffortDefault?: string | null
  effectiveChildEffort?: string
  childEffortAllowed?: string[]
  childModelEffortDefault?: string | null
  /** Token count at which automatic compaction runs: the Session override or the model-derived default. */
  effectiveCompactThresholdTokens?: number
  questions?: SessionQuestionsProjection
  /** Requests on the current model replace private text before sending. */
  textRedaction?: boolean
}

export type MemorySize = {
  bytes: number
  estimatedTokens: number
  contextFraction: number | null
  thresholdFraction: number
  overThreshold: boolean
}

export type HistoryResponse = {
  session?: ChatSessionRecord
  messages?: Message[]
  persistentMemorySnapshot?: string
  memorySize?: MemorySize
  queuedMessages?: Message[]
  queueLength?: number
  latestSeq?: number
  historyVersion?: number
  prefixLength?: number
  windowedHistory?: boolean
  hasEarlier?: boolean
  historyComplete?: boolean
  code?: string
  error?: string
}

type HistoryFetchMode = 'bootstrap' | 'full' | 'after' | 'reconcile'
type PendingQueueAppend = { historyVersion: number; startSeq: number; endSeq: number }

const NO_MESSAGES: Message[] = []

/** `window` is an external Session's transcript; `archive` holds an ordinary Session's originals. */
type TimelineState = { window?: ChatHistoryWindow; messages: Message[]; queuedMessages: Message[]; archive?: ChatHistoryWindow; archivePendingMessages: Message[]; archiveStatus: 'idle' | 'loading' | 'loaded' }
type TimelineAction =
  | { type: 'archive-start'; replace?: boolean }
  // Without a page the loaded rows stay; "refresh" adds what was committed while the live feed was away.
  | { type: 'archive'; page?: ChatHistoryWindow; direction?: 'earlier' | 'later' | 'replace' | 'refresh'; following: Following; reader?: ReaderRange | null }
  | { type: 'archive-reset'; archive?: ChatHistoryWindow }
  | { type: 'page'; page: ChatHistoryWindow; direction: 'earlier' | 'later' | 'replace'; following: Following; reader?: ReaderRange | null }
  | { type: 'messages'; update: Message[] | ((messages: Message[]) => Message[]); archiveMessages?: Message[]; following?: Following }
  | { type: 'queue'; update: Message[] | ((messages: Message[]) => Message[]) }
  | { type: 'atomic'; messages: Message[] | ((messages: Message[]) => Message[]); queuedMessages: Message[]; archiveMessages?: Message[]; following?: Following; window?: ChatHistoryWindow }

function timelineReducer(state: TimelineState, action: TimelineAction): TimelineState {
  if (action.type === 'page') {
    if (!state.window) return state
    const page = pageChatHistory(state.window, action.page, action.direction, action.reader)
    // A live commit may have overtaken this HTTP page. The active tail is already bounded.
    const newer = state.messages.filter(row => (row.__meta?.seq ?? 0) > page.latestSeq)
    let window = extendChatHistory(page, newer, action.following)
    if (newer.length && !window.hasLater && getLatestCommittedMessageSeq(window.rows) < getLatestCommittedMessageSeq(newer)) window = { ...window, hasLater: true }
    return { ...state, window }
  }
  if (action.type === 'archive-start') {
    return { ...state, archiveStatus: 'loading', archivePendingMessages: action.replace ? [] : state.archivePendingMessages }
  }
  if (action.type === 'archive') {
    const { page, direction = 'replace' } = action
    let archive = state.archive
    if (page && direction === 'refresh' && archive) {
      archive = extendArchiveHistory(archive, page.rows, action.following)
      if (page.hasLater) archive = { ...archive, hasLater: true }
    } else if (page) archive = pageChatHistory(archive, page, direction === 'refresh' ? 'replace' : direction, action.reader)
    return { ...state, window: undefined, archiveStatus: 'loaded', archivePendingMessages: [],
      archive: archive && extendArchiveHistory(archive, state.archivePendingMessages, action.following) }
  }
  if (action.type === 'archive-reset') {
    return { ...state, window: undefined, archive: action.archive, archiveStatus: action.archive ? 'loaded' : 'idle', archivePendingMessages: [] }
  }
  if (action.type === 'queue') {
    return { ...state, queuedMessages: typeof action.update === 'function' ? action.update(state.queuedMessages) : action.update }
  }
  const update = action.type === 'atomic' ? action.messages : action.update
  const messages = typeof update === 'function' ? update(state.messages) : update
  const seed = action.type === 'atomic' && action.window
  if (seed || state.window) {
    const live = messages.length <= CONTINUOUS_HISTORY_WINDOW_SIZE ? messages
      : messages.filter((row, index) => row.__meta?.optimistic || index >= messages.length - CONTINUOUS_HISTORY_WINDOW_SIZE)
    let window = seed ? pageChatHistory(undefined, seed, 'replace') : state.window!
    if (seed || action.archiveMessages?.length) {
      window = extendChatHistory(window, messages, action.following ?? false)
      // A detached reader's next page may be in the gap between two HTTP snapshots.
      if (action.type === 'atomic' && !seed && !window.hasLater && getLatestCommittedMessageSeq(messages) > window.latestSeq)
        window = { ...window, hasLater: true }
    }
    return {
      messages: live,
      queuedMessages: action.type === 'atomic' ? action.queuedMessages : state.queuedMessages,
      window, archiveStatus: 'idle', archive: undefined, archivePendingMessages: [],
    }
  }
  return {
    ...state,
    messages,
    archive: action.archiveMessages && state.archive
      ? extendArchiveHistory(state.archive, action.archiveMessages, action.following ?? false) : state.archive,
    archivePendingMessages: action.archiveMessages && state.archiveStatus === 'loading'
      ? mergeContinuousHistory(state.archivePendingMessages, action.archiveMessages) : state.archivePendingMessages,
    ...(action.type === 'atomic' ? { queuedMessages: action.queuedMessages } : {}),
  }
}

type ConfirmedSessionSettings = Partial<Pick<ChatSessionRecord,
  | 'currentNode' | 'cwd'
  | 'model' | 'modelKey' | 'defaultModelKey'
  | 'childModelDefault' | 'childModelPolicySource' | 'childPolicyChain' | 'effectiveChildModelKey'
  | 'effort' | 'effectiveEffort' | 'effortAllowed' | 'effortDefault'
  | 'compactPrewarm' | 'effectiveCompactPrewarm' | 'asyncCompact'
  | 'childEffortDefault' | 'effectiveChildEffort' | 'childEffortAllowed' | 'childModelEffortDefault'
  | 'effectiveCompactThresholdTokens'
>>

/** One mounted Chat's history, queue, draft and send lifetime; viewport and physical transport stay separate. */
export function useChatConversationSync(sessionId: string, webUiIdentityMode: boolean, historyMode: HistoryMode, initialArchiveSeq: number | undefined, following: { readonly current: Following }) {
  const prepared = useMemo(() => peekPreparedChatHistory(sessionId), [sessionId])
  const preparedArchive = useMemo(() => {
    const archive = historyMode === 'continuous' ? peekPreparedChatArchive(sessionId) : undefined
    return archive?.anchorSeq === initialArchiveSeq ? archive : undefined
  }, [sessionId,historyMode,initialArchiveSeq])
  const seededArchive = useMemo((): ChatHistoryWindow | undefined => preparedArchive && {
    rows: mergeContinuousHistory([], preparedArchive.messages), latestSeq: 0, hasEarlier: !!preparedArchive.hasEarlier, hasLater: !!preparedArchive.hasLater,
  }, [preparedArchive])
  const preparedResponseRef = useRef(prepared)
  const [timelineState, dispatchTimeline] = useReducer(timelineReducer, { messages: prepared?.messages || [], queuedMessages: prepared?.queuedMessages || [], archive: seededArchive, archivePendingMessages: [], archiveStatus: preparedArchive ? 'loaded' : 'idle' })
  const windowedHistoryRef = useRef(!!prepared?.windowedHistory)
  const windowed = timelineState.window
  const messages = timelineState.messages
  const messagesRef = useRef(messages)
  messagesRef.current = messages
  const queuedMessages = timelineState.queuedMessages
  // Browser-owned rows for sends made while the Session is busy; same pending-ID records as optimistic rows.
  const [localQueuedSends, setLocalQueuedSends] = useState<Message[]>([])
  // A pending row's object URLs live as long as the row; the server's row has its own image.
  const previewUrlsRef = useRef(new Set<string>())
  useEffect(() => {
    if (!previewUrlsRef.current.size) return
    const shown = new Set([...messages, ...localQueuedSends].flatMap(message => message.parts.map(part => part.inlineData?.url)))
    for (const url of previewUrlsRef.current) {
      if (shown.has(url)) continue
      URL.revokeObjectURL(url)
      previewUrlsRef.current.delete(url)
    }
  }, [localQueuedSends, messages])
  useEffect(() => () => { for (const url of previewUrlsRef.current) URL.revokeObjectURL(url) }, [])
  // Queue snapshot current when the server accepted each busy send; any newer snapshot is authoritative for it.
  const acceptedLocalQueueRef = useRef(new Map<string, Message[]>())
  const blockExpansionCache = useMemo(() => new Map<number, Promise<Message[]>>(), [sessionId])
  const [resolvedContext, setResolvedContext] = useState({ cache: blockExpansionCache, blocks: new Map<number, ContinuousContextRange[]>(), key: '' })
  const rememberContextRanges = useCallback((context: typeof resolvedContext) => {
    // Membership is immutable knowledge, not the active block list. Keep older
    // entries when a queue-racing snapshot cannot yet replace active history.
    setResolvedContext(previous => {
      if (previous.cache !== context.cache) return context
      const blocks = new Map(previous.blocks)
      for (const [id, ranges] of context.blocks) {
        blocks.set(id, [...new Map([...(blocks.get(id) || []), ...ranges].map(range => [`${range.start}:${range.end}`, range])).values()])
      }
      return { ...context, blocks }
    })
  }, [])
  const [contextHistoryError, setContextHistoryError] = useState<string | null>(null)
  const [contextHistoryRetry, setContextHistoryRetry] = useState(0)
  const archive = timelineState.archive
  const archiveRows = archive?.rows ?? NO_MESSAGES
  const contextDemand = useMemo(() => getContinuousContextDemand(messages, archiveRows), [messages, archiveRows])
  const contextDemandKey = `${sessionId}|${getContinuousContextDemandKey(contextDemand)}`
  const archiveMessagesRef = useRef(archiveRows)
  archiveMessagesRef.current = windowed?.rows ?? archiveRows
  const historyModeRef = useRef(historyMode)
  historyModeRef.current = historyMode
  const loadContextRanges = useCallback(async (demand: ContinuousContextDemand[]) => {
    const expandBlock = (id: number): Promise<Message[]> => {
      let request = blockExpansionCache.get(id)
      if (!request) {
        request = fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/context-blocks/${id}/expand`)
          .then(async response => {
            if (!response.ok) throw new Error(t('chat.history.failedShort'))
            return (await response.json()).messages as Message[]
          }).catch(error => { blockExpansionCache.delete(id); throw error })
        blockExpansionCache.set(id, request)
      }
      return request
    }
    const entries = await Promise.all(demand.map(async ({ message, sequences }) => [message.__meta!.contextBlock!.id,
      await resolveContinuousContextRanges([message], sequences, expandBlock)] as const))
    return { cache: blockExpansionCache, blocks: new Map(entries), key: `${sessionId}|${getContinuousContextDemandKey(demand)}` }
  }, [blockExpansionCache, sessionId])
  useEffect(() => {
    if (historyMode !== 'continuous') return
    if (contextHistoryError === contextDemandKey) return
    if (resolvedContext.cache === blockExpansionCache && resolvedContext.key === contextDemandKey) return
    let cancelled = false
    setContextHistoryError(null)
    void loadContextRanges(contextDemand)
      .then(context => { if (!cancelled) rememberContextRanges(context) })
      .catch(() => { if (!cancelled) setContextHistoryError(contextDemandKey) })
    return () => { cancelled = true }
    // Snapshots preserve loaded anchors before publication; paging and mode switches
    // resolve only the newly needed original rows. Ordinary active-only tails do not expand CTX.
  }, [blockExpansionCache, contextDemandKey, contextHistoryRetry, historyMode, loadContextRanges, rememberContextRanges, resolvedContext.cache, resolvedContext.key])
  const [archivePage, setArchivePage] = useState({ loaded: !!preparedArchive, loading: false, error: false, direction: 'initial' as ArchivePageDirection })
  const archiveRequestRef = useRef<AbortController | null>(null)
  const [historySnapshotRevision, setHistorySnapshotRevision] = useState(0)
  // A prepared Archive window is only a seed: its read can precede the
  // parallel active snapshot even when that snapshot already matches live state.
  const archiveSnapshotRevisionRef = useRef(-1)
  // The last turn jump's seq, so Retry after a failed 'around' load repeats it.
  const lastAroundSeqRef = useRef<number | undefined>(undefined)
  const loadArchivePage = useCallback(async (direction: ArchivePageDirection = 'initial', beforePublish?: (rows: Message[]) => ReaderRange | null | false | void, aroundSeq?: number): Promise<Message[]> => {
    if (direction === 'around') {
      aroundSeq ??= lastAroundSeqRef.current
      if (aroundSeq === undefined) return []
      lastAroundSeqRef.current = aroundSeq
    }
    if (archiveRequestRef.current) {
      if (direction !== 'latest' && direction !== 'around') return []
      archiveRequestRef.current.abort()
    }
    const controller = new AbortController()
    archiveRequestRef.current = controller
    const anchorSeq = direction === 'around' ? aroundSeq : direction === 'initial' ? initialArchiveSeq : undefined
    const restoringAnchor = anchorSeq !== undefined
    setArchivePage(previous => ({ ...previous, loading: true, error: false, direction }))
    const windowed = windowedHistoryRef.current
    let replace = direction === 'initial' || direction === 'latest' || direction === 'around'
    if (!windowed) dispatchTimeline({ type: 'archive-start', replace })
    const seq = (direction === 'earlier' ? archiveMessagesRef.current[0] : direction === 'later' ? archiveMessagesRef.current.at(-1) : undefined)?.__meta?.seq
    const query = seq ? `?${direction === 'earlier' ? 'beforeSeq' : 'afterSeq'}=${seq}` : ''
    const fetchPage = async (pageQuery: string) => {
      const response = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/history/continuous${pageQuery}`, { signal: controller.signal })
      if (!response.ok) throw new Error(t('chat.history.failedShort'))
      const page = await response.json()
      if (windowed && page.historyVersion !== representedHistoryVersionRef.current) throw new Error(t('chat.history.failedShort'))
      return page
    }
    // The page failed or nobody waits for it any more: keep the loaded rows, with commits held meanwhile.
    const dropPage = (error = false) => {
      if (!windowed) dispatchTimeline({ type: 'archive', following: following.current })
      setArchivePage(previous => ({ ...previous, loading: false, error }))
    }
    try {
      // Two bounded pages surround the saved row, leaving room to restore its pixel offset.
      // No previously loaded pages or whole-Archive scan are needed after a remount.
      let data
      if (restoringAnchor) {
        const [earlier, later] = await Promise.all([
          fetchPage(`?beforeSeq=${anchorSeq! + 1}`),
          fetchPage(`?afterSeq=${anchorSeq}`),
        ])
        data = { messages: [...earlier.messages, ...later.messages], latestSeq: later.latestSeq,
          firstSeq: earlier.firstSeq ?? later.firstSeq, lastSeq: later.lastSeq ?? earlier.lastSeq,
          hasEarlier: earlier.hasMore, hasLater: later.hasMore }
      } else data = await fetchPage(query)
      // Nobody paging to these rows: they are the ones committed while the live feed was away.
      let refresh = !windowed && direction === 'later' && !beforePublish
      if (refresh && data.hasMore && following.current) {
        // More than a page was missed. A reader following the end goes on from the latest page;
        // one who scrolls away meanwhile keeps the loaded rows and pages to the rest.
        const latest = await fetchPage('')
        if (following.current) {
          data = latest
          refresh = false
          replace = true
        }
      }
      if (controller.signal.aborted) return []
      const rows = Array.isArray(data.messages) ? data.messages as Message[] : []
      const reader = beforePublish?.(rows)
      if (reader === false) {
        dropPage()
        return []
      }
      const pageDirection = !replace && (direction === 'earlier' || direction === 'later') ? direction : 'replace'
      const loaded = {
        page: {
          rows, latestSeq: data.latestSeq,
          hasEarlier: restoringAnchor ? !!data.hasEarlier : !!data.hasMore,
          hasLater: restoringAnchor ? !!data.hasLater : pageDirection === 'later' && !!data.hasMore,
        },
        following: following.current, reader: reader || null,
      }
      if (windowed) dispatchTimeline({ type: 'page', direction: pageDirection, ...loaded })
      else dispatchTimeline({ type: 'archive', direction: refresh ? 'refresh' : pageDirection, ...loaded })
      setArchivePage({ loaded: true, loading: false, error: false, direction })
      return rows
    } catch (error) {
      if (!controller.signal.aborted) {
        // A failed page of a dropped jump is dropped the same way.
        dropPage(direction !== 'around' || beforePublish?.([]) !== false)
        controller.abort()
      }
      return []
    } finally {
      if (archiveRequestRef.current === controller) archiveRequestRef.current = null
    }
  }, [following, initialArchiveSeq, sessionId])
  const setMessages = useCallback((update: Message[] | ((messages: Message[]) => Message[]), archiveMessages?: Message[]) => dispatchTimeline({ type: 'messages', update, archiveMessages, following: following.current }), [following])
  const setQueuedMessages = useCallback((update: Message[] | ((messages: Message[]) => Message[])) => dispatchTimeline({ type: 'queue', update }), [])
  const [sessionMissing, setSessionMissing] = useState(false)
  const [loading, setLoading] = useState(false)
  const [pendingControl, setPendingControl] = useState<SessionControlAction | null>(null)
  const [controlFeedback, setControlFeedback] = useState<SessionControlFeedback | null>(null)
  const pendingControlRef = useRef<{ id: string; action: SessionControlAction; timer: number; accepted: boolean; queuedAtStart: number } | null>(null)
  const lastControlIdRef = useRef<string | null>(null)
  const clearPendingControl = useCallback(() => {
    if (pendingControlRef.current) window.clearTimeout(pendingControlRef.current.timer)
    pendingControlRef.current = null
    setPendingControl(null)
  }, [])
  useEffect(() => {
    setPendingControl(null); setControlFeedback(null); lastControlIdRef.current = null
    return () => { if (pendingControlRef.current) window.clearTimeout(pendingControlRef.current.timer); pendingControlRef.current = null }
  }, [sessionId])
  const [sessionBusy, setSessionBusy] = useState(false)
  const [sessionQueueLength, setSessionQueueLength] = useState(0)
  const [connectionState, setConnectionState] = useState<'connected' | 'connecting' | 'disconnected' | 'reconnecting'>('connecting')
  const [reconnectCountdown, setReconnectCountdown] = useState<number>(0)
  // null: no failure; '' : unavailable without a stated reason.
  const [stateUnavailableReason, setStateUnavailableReason] = useState<string | null>(null)
  const [streamingAssistantDraft, setStreamingAssistantDraft] = useState<StreamingAssistantDraft | null>(null)
  const streamingAssistantDraftRef = useRef<StreamingAssistantDraft | null>(null)
  const clearStreamingAssistantDraft = useCallback(() => {
    streamingAssistantDraftRef.current = null
    setStreamingAssistantDraft(null)
  }, [])
  const [toolCallActivity, setToolCallActivity] = useState<ToolCallActivity>()
  const [toolScriptProgress, setToolScriptProgress] = useState<Record<string, ToolScriptSubCall[]>>({})
  const [sessionRecord, setSessionRecord] = useState<ChatSessionRecord | null>(prepared?.session || null)
  const [persistentMemorySnapshot, setPersistentMemorySnapshot] = useState('')
  const [memorySize, setMemorySize] = useState<MemorySize | null>(null)
  const [historyLoaded, setHistoryLoaded] = useState(!!prepared)
  const [isFullHistoryLoaded, setIsFullHistoryLoaded] = useState(false)
  const [earlierHistoryError, setEarlierHistoryError] = useState(false)
  const lastKnownTimestampRef = useRef<number>(0)
  const pendingSentMessageIdsRef = useRef<Set<string>>(new Set())
  const sessionBusyRef = useRef(false)
  const sessionQueueLengthRef = useRef(0)
  const sessionMessageCountRef = useRef(0)
  const sessionLatestSeqRef = useRef(0)
  const sessionHistoryVersionRef = useRef(0)
  const representedMessageCountRef = useRef(0)
  const representedHistoryVersionRef = useRef(0)
  const latestCommittedSeqRef = useRef(0)
  const hasTrustedHistoryFrontierRef = useRef(false)
  const historyBootstrapStartedRef = useRef(false)
  const fullHistoryLoadedRef = useRef(false)
  const reconnectAwaitingStateRef = useRef(false)
  const queueRefreshNeededRef = useRef(false)
  const historyGapDetectedRef = useRef(false)
  const pendingQueueAppendRef = useRef<PendingQueueAppend | null>(null)
  const atomicRecoveryScheduledRef = useRef(false)
  const queuedMessagesRef = useRef<Message[]>([])
  const sessionStateInitializedRef = useRef(false)
  const historyRequestGateRef = useRef(createLatestRequestGate())
  const historyAbortControllerRef = useRef<AbortController | null>(null)
  const historyInFlightRef = useRef<{ sessionId: string; promise: Promise<boolean>; controller: AbortController } | null>(null)
  const historyTrailingRefreshRef = useRef(false)
  const historyEventVersionRef = useRef(0)
  const historyStateEventVersionRef = useRef(0)
  const historyModelStreamEventVersionRef = useRef(0)
  const historyEventsRef = useRef<Array<{ version: number; message: Message }>>([])
  const historyRefreshTimeoutRef = useRef<number | null>(null)

  useEffect(() => {
    preparedResponseRef.current = prepared
    windowedHistoryRef.current = !!prepared?.windowedHistory
    sessionLatestSeqRef.current = prepared?.latestSeq ?? 0
    setMessages(prepared?.messages || [])
    dispatchTimeline({ type: 'archive-reset', archive: seededArchive })
    archiveRequestRef.current?.abort()
    archiveRequestRef.current = null
    archiveSnapshotRevisionRef.current = -1
    setArchivePage({ loaded: !!preparedArchive, loading: false, error: false, direction: 'initial' })
    setHistoryLoaded(!!prepared)
    setIsFullHistoryLoaded(prepared?.historyComplete === true)
    setEarlierHistoryError(false)
    clearStreamingAssistantDraft()
    setToolScriptProgress({})
    setToolCallActivity(undefined)
    setQueuedMessages(prepared?.queuedMessages || [])
    setLocalQueuedSends([])
    acceptedLocalQueueRef.current.clear()
    setSessionRecord(prepared?.session || null)
    setSessionBusy(!!prepared?.session && isSessionTurnActive(prepared.session))
    setSessionQueueLength(prepared?.queueLength || 0)
    sessionBusyRef.current = !!prepared?.session && isSessionTurnActive(prepared.session)
    sessionQueueLengthRef.current = prepared?.queueLength || 0
    sessionMessageCountRef.current = prepared?.session?.messageCount || 0
    sessionHistoryVersionRef.current = prepared?.historyVersion || 0
    representedMessageCountRef.current = countCommittedHistoryMessages(prepared?.messages || [])
    representedHistoryVersionRef.current = prepared?.historyVersion || 0
    latestCommittedSeqRef.current = getLatestCommittedMessageSeq(prepared?.messages || [])
    hasTrustedHistoryFrontierRef.current = false
    historyBootstrapStartedRef.current = false
    fullHistoryLoadedRef.current = prepared?.historyComplete === true
    reconnectAwaitingStateRef.current = false
    queueRefreshNeededRef.current = false
    historyGapDetectedRef.current = false
    pendingQueueAppendRef.current = null
    atomicRecoveryScheduledRef.current = false
    queuedMessagesRef.current = prepared?.queuedMessages || []
    pendingSentMessageIdsRef.current.clear()
    sessionStateInitializedRef.current = !!prepared?.session
    historyRequestGateRef.current.invalidate()
    historyAbortControllerRef.current?.abort()
    historyAbortControllerRef.current = null
    historyInFlightRef.current = null
    historyTrailingRefreshRef.current = false
    historyEventVersionRef.current = 0
    historyStateEventVersionRef.current = 0
    historyModelStreamEventVersionRef.current = 0
    historyEventsRef.current = []
    setPersistentMemorySnapshot('')
    setMemorySize(null)
  }, [clearStreamingAssistantDraft, sessionId])

  useEffect(() => {
    sessionBusyRef.current = sessionBusy
  }, [sessionBusy])

  useEffect(() => {
    sessionQueueLengthRef.current = sessionQueueLength
  }, [sessionQueueLength])

  useEffect(() => {
    queuedMessagesRef.current = queuedMessages
  }, [queuedMessages])

  // The server preview or canonical history takes over a busy send's row by client identity. After
  // acceptance, the next queue snapshot owns it even without identity (older servers, capped previews).
  useEffect(() => {
    if (!localQueuedSends.length) return
    const owned = new Set([...queuedMessages, ...messages].filter(message => !message.__meta?.optimistic).map(getClientMessageId))
    const accepted = acceptedLocalQueueRef.current
    const superseded = new Set(localQueuedSends.map(getClientMessageId).filter((id): id is string =>
      !!id && (owned.has(id) || accepted.has(id) && accepted.get(id) !== queuedMessages)))
    if (!superseded.size) return
    for (const id of superseded) accepted.delete(id)
    setLocalQueuedSends(previous => previous.filter(message => !superseded.has(getClientMessageId(message)!)))
  }, [localQueuedSends, messages, queuedMessages])

  useEffect(() => {
    if (!sessionBusy) {
      clearStreamingAssistantDraft()
    }
  }, [clearStreamingAssistantDraft, sessionBusy])

  const applySessionState = useCallback((session: ChatSessionRecord | null | undefined) => {
    if (!session || typeof session.id !== 'string') return
    const nextBusy = isSessionTurnActive(session)
    const previousBusy = sessionBusyRef.current
    const nextQueueLength = typeof session.queueLength === 'number' ? session.queueLength : 0
    const nextMessageCount = typeof session.messageCount === 'number' ? session.messageCount : 0
    const nextHistoryVersion = typeof session.historyVersion === 'number' ? session.historyVersion : 0
    sessionBusyRef.current = nextBusy
    const pending = pendingControlRef.current
    if (pending && (pending.action === 'continue' && nextBusy
      || pending.action === 'stop' && (previousBusy && !nextBusy || !!session.runtimeState?.stopping)
      || pending.action === 'dequeue' && nextQueueLength < pending.queuedAtStart
      || pending.action === 'cancel-compaction' && !session.runtimeState?.compaction
      || pending.action === 'compact' && !!session.runtimeState?.compaction)) clearPendingControl()
    if (previousBusy !== nextBusy) setControlFeedback(previous => {
      if (!previous || previous.status === 'accepted' || previous.status === 'noop') return null
      return previous.action === 'stop' && !nextBusy || previous.action === 'continue' && nextBusy ? null : previous
    })
    sessionQueueLengthRef.current = nextQueueLength
    sessionMessageCountRef.current = nextMessageCount
    sessionLatestSeqRef.current = session.latestMessageSeq ?? 0
    sessionHistoryVersionRef.current = nextHistoryVersion
    sessionStateInitializedRef.current = true
    setSessionRecord(session)
    setSessionBusy(nextBusy)
    setSessionQueueLength(nextQueueLength)
  }, [clearPendingControl])

  const fetchHistory = useCallback(async (requestedMode: HistoryFetchMode = 'full') => {
    let mode = requestedMode
    if (mode === 'reconcile') {
      if (!historyBootstrapStartedRef.current) return true
      const windowed = windowedHistoryRef.current
      const decision = decideHistoryReconciliation({
        fullHistoryLoaded: fullHistoryLoadedRef.current,
        // A rolling tail can shrink or stay the same size while hundreds of rows arrive.
        serverMessageCount: windowed ? Math.max(sessionLatestSeqRef.current, latestCommittedSeqRef.current) : sessionMessageCountRef.current,
        representedMessageCount: windowed ? latestCommittedSeqRef.current : representedMessageCountRef.current,
        serverHistoryVersion: sessionHistoryVersionRef.current,
        representedHistoryVersion: representedHistoryVersionRef.current,
        hasTrustedFrontier: hasTrustedHistoryFrontierRef.current,
        queueRefreshNeeded: queueRefreshNeededRef.current,
        gapDetected: historyGapDetectedRef.current,
      })
      if (decision === 'none') {
        reconnectAwaitingStateRef.current = false
        return true
      }
      mode = windowed && sessionLatestSeqRef.current - latestCommittedSeqRef.current > HISTORY_BOOTSTRAP_TAIL_LENGTH ? 'full' : decision
    }

    const activeRequest = historyInFlightRef.current
    if (activeRequest?.sessionId === sessionId) {
      historyTrailingRefreshRef.current = true
      return activeRequest.promise
    }

    const requestSequence = historyRequestGateRef.current.begin()
    const eventVersionAtStart = historyEventVersionRef.current
    const stateEventVersionAtStart = historyStateEventVersionRef.current
    const modelStreamEventVersionAtStart = historyModelStreamEventVersionRef.current
    const modelStreamDraftAtStart = streamingAssistantDraftRef.current
    const controller = new AbortController()
    historyAbortControllerRef.current = controller

    const requestJson = async (query = ''): Promise<{ response: Response; data: HistoryResponse }> => {
      if (mode === 'bootstrap' && preparedResponseRef.current && query === `?tail=${HISTORY_BOOTSTRAP_TAIL_LENGTH}`) {
        const data = preparedResponseRef.current
        preparedResponseRef.current = null
        discardPreparedChatHistory(sessionId)
        return { response: new Response(null, { status: 200 }), data }
      }
      const response = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/history${query}`, {
        signal: controller.signal,
      })
      const data = await response.json().catch(() => ({})) as HistoryResponse
      return { response, data }
    }

    const requestPromise = (async () => {
      const isCurrent = () => historyRequestGateRef.current.isCurrent(requestSequence)
      const handleMissing = (response: Response): boolean | null => {
        if (response.status !== 404) return null
        if (historyStateEventVersionRef.current > stateEventVersionAtStart) return true
        setSessionMissing(true)
        archiveRequestRef.current?.abort()
        dispatchTimeline({ type: 'archive-reset' })
        setMessages([])
        setQueuedMessages([])
        setSessionQueueLength(0)
        setPersistentMemorySnapshot('')
        setMemorySize(null)
        lastKnownTimestampRef.current = 0
        representedMessageCountRef.current = 0
        latestCommittedSeqRef.current = 0
        hasTrustedHistoryFrontierRef.current = false
        pendingQueueAppendRef.current = null
        atomicRecoveryScheduledRef.current = false
        fullHistoryLoadedRef.current = true
        setIsFullHistoryLoaded(true)
        setHistoryLoaded(true)
        return false
      }
      const prepareSnapshotContext = async (snapshot: Message[]) => {
        if (historyModeRef.current !== 'continuous' || windowedHistoryRef.current) return
        let demandKey = ''
        try {
          let loaded: Message[]
          let context: typeof resolvedContext
          do {
            loaded = archiveMessagesRef.current
            const demand = getContinuousContextDemand(snapshot, loaded)
            demandKey = `${sessionId}|${getContinuousContextDemandKey(demand)}`
            context = await loadContextRanges(demand)
          } while (isCurrent() && loaded !== archiveMessagesRef.current)
          if (isCurrent()) { rememberContextRanges(context); setContextHistoryError(null) }
        } catch {
          if (isCurrent()) setContextHistoryError(demandKey)
        }
      }
      const concurrentMessages = () => historyEventsRef.current
        .filter(entry => entry.version > eventVersionAtStart)
        .map(entry => entry.message)
      const updateFrontier = (data: HistoryResponse, snapshotMessages: Message[], complete: boolean) => {
        const version = typeof data.historyVersion === 'number'
          ? data.historyVersion
          : typeof data.session?.historyVersion === 'number' ? data.session.historyVersion : 0
        representedHistoryVersionRef.current = version
        const responseLatestSeq = typeof data.latestSeq === 'number' ? data.latestSeq : getLatestCommittedMessageSeq(snapshotMessages)
        const hasAuthoritativeFrontier = typeof data.latestSeq === 'number'
        if (hasAuthoritativeFrontier) {
          let contiguousLatestSeq = responseLatestSeq
          const concurrentSeqs = concurrentMessages()
            .map(message => message.__meta?.seq)
            .filter((seq): seq is number => Number.isSafeInteger(seq))
          for (const seq of [...new Set(concurrentSeqs)].sort((left, right) => left - right)) {
            contiguousLatestSeq = advanceHistorySeqFrontier(contiguousLatestSeq, seq).latestSeq
          }
          latestCommittedSeqRef.current = contiguousLatestSeq
        } else {
          latestCommittedSeqRef.current = Math.max(responseLatestSeq, getLatestCommittedMessageSeq(concurrentMessages()))
        }
        hasTrustedHistoryFrontierRef.current = hasAuthoritativeFrontier
        if (complete) {
          fullHistoryLoadedRef.current = true
          setIsFullHistoryLoaded(true)
          setEarlierHistoryError(false)
        }
      }
      const applyMetadata = (data: HistoryResponse, deferTimeline = false): boolean => {
        const hasNewerStreamState = historyStateEventVersionRef.current > stateEventVersionAtStart
        const historyQueueLength = typeof data.queueLength === 'number' ? data.queueLength : null
        const hasNewerMismatchedQueue = hasNewerStreamState
          && historyQueueLength !== null
          && historyQueueLength !== sessionQueueLengthRef.current
        if (!hasNewerStreamState) {
          setSessionMissing(false)
          applySessionState(data.session)
        }
        if (hasNewerMismatchedQueue) {
          queueRefreshNeededRef.current = true
          historyTrailingRefreshRef.current = true
        } else if (!deferTimeline) {
          setQueuedMessages(Array.isArray(data.queuedMessages) ? data.queuedMessages : [])
          queueRefreshNeededRef.current = false
        }
        setPersistentMemorySnapshot(typeof data.persistentMemorySnapshot === 'string' ? data.persistentMemorySnapshot : '')
        setMemorySize(data.memorySize ?? null)
        if (!hasNewerStreamState && typeof data.queueLength === 'number') setSessionQueueLength(data.queueLength)
        return hasNewerMismatchedQueue
      }
      const maybeClearDraft = (snapshotMessages: Message[]) => {
        const current = streamingAssistantDraftRef.current
        if (current) {
          const reconciled = snapshotMessages
            .filter(message => message.role === 'model' && message.__meta?.llmSegment
              && message.__meta?.llmRequestId === current.llmRequestId)
            .sort((a, b) => (a.__meta?.llmSegment?.outputEndExclusive || 0) - (b.__meta?.llmSegment?.outputEndExclusive || 0))
            .reduce<StreamingAssistantDraft | null>(reconcileCommittedModelDraft, current)
          if (reconciled !== current) {
            streamingAssistantDraftRef.current = reconciled
            setStreamingAssistantDraft(reconciled)
          }
        }
        if (shouldClearDraftAfterHistory({
          draftAtRequestStart: modelStreamDraftAtStart,
          currentDraft: streamingAssistantDraftRef.current,
          hasNewerStreamEvent: historyModelStreamEventVersionRef.current > modelStreamEventVersionAtStart,
          snapshotMessages,
        })) clearStreamingAssistantDraft()
      }
      const updateLastTimestamp = (snapshotMessages: Message[]) => {
        const lastTimestamp = snapshotMessages.reduce((latest, message) => Math.max(latest, message.__meta?.timestamp || 0), 0)
        lastKnownTimestampRef.current = Math.max(lastKnownTimestampRef.current, lastTimestamp)
      }
      const applyFullSnapshot = (data: HistoryResponse, snapshotMessages: Message[]) => {
        const concurrent = concurrentMessages()
        const pending = pendingQueueAppendRef.current
        const responseLatestSeq = typeof data.latestSeq === 'number' ? data.latestSeq : getLatestCommittedMessageSeq(snapshotMessages)
        const responseVersion = typeof data.historyVersion === 'number' ? data.historyVersion : 0
        const pendingCovered = !pending || responseVersion !== pending.historyVersion || responseLatestSeq >= pending.endSeq
        const queueMismatch = applyMetadata(data, true)
        if (!pendingCovered || queueMismatch) {
          historyTrailingRefreshRef.current = true
          return false
        }
        const windowed = data.windowedHistory === true
        const replace = windowed && (!fullHistoryLoadedRef.current || mode === 'bootstrap' || responseVersion !== representedHistoryVersionRef.current || following.current)
        if (replace) {
          archiveRequestRef.current?.abort()
          archiveRequestRef.current = null
          setArchivePage({ loaded: true, loading: false, error: false, direction: 'initial' })
        }
        windowedHistoryRef.current = windowed
        dispatchTimeline({
          type: 'atomic',
          window: replace ? { rows: snapshotMessages, latestSeq: responseLatestSeq, hasEarlier: !!data.hasEarlier, hasLater: false } : undefined,
          following: following.current,
          archiveMessages: windowed && !replace ? snapshotMessages : undefined,
          messages: currentMessages => {
            const merged = mergeHistorySnapshot({ snapshot: snapshotMessages, concurrentMessages: concurrent, currentMessages, pendingClientMessageIds: pendingSentMessageIdsRef.current })
            representedMessageCountRef.current = countCommittedHistoryMessages(merged)
            return merged
          },
          queuedMessages: Array.isArray(data.queuedMessages) ? data.queuedMessages : [],
        })
        queuedMessagesRef.current = Array.isArray(data.queuedMessages) ? data.queuedMessages : []
        if (pending) {
          pendingQueueAppendRef.current = null
          atomicRecoveryScheduledRef.current = false
        }
        queueRefreshNeededRef.current = false
        for (const message of snapshotMessages) {
          const clientMessageId = getClientMessageId(message)
          if (clientMessageId) pendingSentMessageIdsRef.current.delete(clientMessageId)
        }
        updateFrontier(data, snapshotMessages, true)
        updateLastTimestamp(snapshotMessages)
        return true
      }
      const applySnapshotBeforePendingQueueAppend = (data: HistoryResponse, snapshotMessages: Message[]) => {
        const pending = pendingQueueAppendRef.current
        if (!pending) return false
        const responseLatestSeq = typeof data.latestSeq === 'number' ? data.latestSeq : getLatestCommittedMessageSeq(snapshotMessages)
        const responseVersion = typeof data.historyVersion === 'number' ? data.historyVersion : 0
        if (responseVersion !== pending.historyVersion || responseLatestSeq >= pending.startSeq) return false
        const concurrent = concurrentMessages()
        setMessages(currentMessages => {
          const merged = mergeHistorySnapshot({ snapshot: snapshotMessages, concurrentMessages: concurrent, currentMessages, pendingClientMessageIds: pendingSentMessageIdsRef.current })
          representedMessageCountRef.current = countCommittedHistoryMessages(merged)
          return merged
        })
        for (const message of snapshotMessages) {
          const clientMessageId = getClientMessageId(message)
          if (clientMessageId) pendingSentMessageIdsRef.current.delete(clientMessageId)
        }
        updateFrontier(data, snapshotMessages, true)
        updateLastTimestamp(snapshotMessages)
        historyGapDetectedRef.current = true
        queueRefreshNeededRef.current = true
        historyTrailingRefreshRef.current = true
        return true
      }
      const fetchAndApplyFull = async (): Promise<boolean> => {
        const { response, data } = await requestJson(windowedHistoryRef.current ? `?tail=${HISTORY_BOOTSTRAP_TAIL_LENGTH}` : '')
        if (!isCurrent()) return true
        const missing = handleMissing(response)
        if (missing !== null) return missing
        if (!response.ok) throw new Error(data.error || t('chat.history.fetchFailed', { status: response.status }))
        const snapshotMessages = Array.isArray(data.messages) ? data.messages : []
        await prepareSnapshotContext(snapshotMessages)
        if (!isCurrent()) return true
        if (!applyFullSnapshot(data, snapshotMessages)) return true
        if (data.windowedHistory && !snapshotMessages.length && data.hasEarlier) void loadArchivePage('latest')
        maybeClearDraft(snapshotMessages)
        setHistorySnapshotRevision(revision => revision + 1)
        historyGapDetectedRef.current = false
        reconnectAwaitingStateRef.current = false
        historyEventsRef.current = []
        if (historyStateEventVersionRef.current > stateEventVersionAtStart) historyTrailingRefreshRef.current = true
        setHistoryLoaded(true)
        return true
      }

      try {
        if (mode === 'bootstrap') {
          const { response, data } = await requestJson(`?tail=${HISTORY_BOOTSTRAP_TAIL_LENGTH}`)
          if (!isCurrent()) return true
          const missing = handleMissing(response)
          if (missing !== null) return missing
          if (!response.ok) throw new Error(data.error || t('chat.history.fetchRecentFailed', { status: response.status }))
          const tailMessages = Array.isArray(data.messages) ? data.messages : []
          if (data.windowedHistory) {
            windowedHistoryRef.current = true
            if (!applyFullSnapshot(data, tailMessages)) return true
            maybeClearDraft(tailMessages)
            historyEventsRef.current = []
            if (historyStateEventVersionRef.current > stateEventVersionAtStart) historyTrailingRefreshRef.current = true
            setHistoryLoaded(true)
            if (initialArchiveSeq !== undefined || !tailMessages.length && data.hasEarlier) void loadArchivePage('initial')
            return true
          }
          await prepareSnapshotContext(tailMessages)
          if (!isCurrent()) return true
          applyMetadata(data)
          const concurrent = concurrentMessages()
          setMessages(currentMessages => mergeHistorySnapshot({
            snapshot: tailMessages,
            concurrentMessages: concurrent,
            currentMessages,
            pendingClientMessageIds: pendingSentMessageIdsRef.current,
          }))
          updateFrontier(data, tailMessages, false)
          updateLastTimestamp(tailMessages)
          maybeClearDraft(tailMessages)

          const prefixLength = typeof data.prefixLength === 'number' ? data.prefixLength : 0
          const historyVersion = typeof data.historyVersion === 'number'
            ? data.historyVersion
            : typeof data.session?.historyVersion === 'number' ? data.session.historyVersion : 0
          if (prefixLength > 0) {
            const prefixResult = await requestJson(`?prefixLength=${prefixLength}&historyVersion=${historyVersion}`)
            if (!isCurrent()) return true
            if (prefixResult.response.status === 409 && prefixResult.data.code === 'SESSION_HISTORY_BOUNDARY_STALE') {
              return fetchAndApplyFull()
            }
            if (!prefixResult.response.ok) {
              setEarlierHistoryError(true)
              return true
            }
            const prefixMessages = Array.isArray(prefixResult.data.messages) ? prefixResult.data.messages : []
            const assembledSnapshot = [...prefixMessages, ...tailMessages]
            await prepareSnapshotContext(assembledSnapshot)
            if (!isCurrent()) return true
            if (!applyFullSnapshot(data, assembledSnapshot)
              && !applySnapshotBeforePendingQueueAppend(data, assembledSnapshot)) return true
          } else {
            setMessages(currentMessages => {
              representedMessageCountRef.current = countCommittedHistoryMessages(currentMessages)
              return currentMessages
            })
            updateFrontier(data, tailMessages, true)
          }
          historyEventsRef.current = []
          if (historyStateEventVersionRef.current > stateEventVersionAtStart) historyTrailingRefreshRef.current = true
          setHistoryLoaded(true)
          return true
        }

        if (mode === 'full') return fetchAndApplyFull()

        const historyVersion = representedHistoryVersionRef.current
        const afterSeq = latestCommittedSeqRef.current
        const { response, data } = await requestJson(`?afterSeq=${afterSeq}&historyVersion=${historyVersion}`)
        if (!isCurrent()) return true
        const missing = handleMissing(response)
        if (missing !== null) return missing
        if (response.status === 409 && data.code === 'SESSION_HISTORY_BOUNDARY_STALE') return fetchAndApplyFull()
        if (!response.ok) throw new Error(data.error || t('chat.history.reconcileFailed', { status: response.status }))
        const appendedMessages = Array.isArray(data.messages) ? data.messages : []
        if (data.windowedHistory && (data.latestSeq ?? 0) > afterSeq && appendedMessages[0]?.__meta?.seq !== afterSeq + 1) return fetchAndApplyFull()
        const pending = pendingQueueAppendRef.current
        const responseLatestSeq = typeof data.latestSeq === 'number' ? data.latestSeq : getLatestCommittedMessageSeq(appendedMessages)
        const responseVersion = typeof data.historyVersion === 'number' ? data.historyVersion : historyVersion
        const queueMismatch = applyMetadata(data, true)
        if (queueMismatch || pending && responseVersion === pending.historyVersion && responseLatestSeq < pending.endSeq) {
          historyTrailingRefreshRef.current = true
          return true
        }
        dispatchTimeline({
          type: 'atomic',
          following: following.current,
          archiveMessages: data.windowedHistory ? appendedMessages : undefined,
          messages: currentMessages => {
            const merged = mergeHistoryMessages(currentMessages, appendedMessages)
            representedMessageCountRef.current = countCommittedHistoryMessages(merged)
            return merged
          },
          queuedMessages: Array.isArray(data.queuedMessages) ? data.queuedMessages : [],
        })
        queuedMessagesRef.current = Array.isArray(data.queuedMessages) ? data.queuedMessages : []
        if (pending) {
          pendingQueueAppendRef.current = null
          atomicRecoveryScheduledRef.current = false
        }
        queueRefreshNeededRef.current = false
        for (const message of appendedMessages) {
          const clientMessageId = getClientMessageId(message)
          if (clientMessageId) pendingSentMessageIdsRef.current.delete(clientMessageId)
        }
        updateFrontier(data, appendedMessages, true)
        updateLastTimestamp(appendedMessages)
        maybeClearDraft(appendedMessages)
        setHistorySnapshotRevision(revision => revision + 1)
        historyGapDetectedRef.current = false
        reconnectAwaitingStateRef.current = false
        historyEventsRef.current = []
        if (historyStateEventVersionRef.current > stateEventVersionAtStart) historyTrailingRefreshRef.current = true
        setHistoryLoaded(true)
        return true
      } catch (error) {
        if (controller.signal.aborted) return true
        if (pendingQueueAppendRef.current) atomicRecoveryScheduledRef.current = false
        console.error('Failed to fetch history:', error)
        if (mode === 'bootstrap') {
          setEarlierHistoryError(true)
          setHistoryLoaded(true)
        }
        return true
      } finally {
        if (historyAbortControllerRef.current === controller) historyAbortControllerRef.current = null
      }
    })()

    historyInFlightRef.current = { sessionId, promise: requestPromise, controller }
    void requestPromise.finally(() => {
      if (historyInFlightRef.current?.controller !== controller) return
      historyInFlightRef.current = null
      if (!historyTrailingRefreshRef.current || !historyRequestGateRef.current.isCurrent(requestSequence)) return
      historyTrailingRefreshRef.current = false
      historyRefreshTimeoutRef.current = window.setTimeout(() => {
        historyRefreshTimeoutRef.current = null
        void fetchHistory('reconcile')
      }, 0)
    })
    return requestPromise
  }, [applySessionState, clearStreamingAssistantDraft, following, initialArchiveSeq, loadArchivePage, loadContextRanges, rememberContextRanges, sessionId])

  const scheduleAtomicRecovery = useCallback(() => {
    if (atomicRecoveryScheduledRef.current) return
    atomicRecoveryScheduledRef.current = true
    if (historyRefreshTimeoutRef.current !== null) window.clearTimeout(historyRefreshTimeoutRef.current)
    historyRefreshTimeoutRef.current = window.setTimeout(() => {
      historyRefreshTimeoutRef.current = null
      void fetchHistory('reconcile')
    }, 0)
  }, [fetchHistory])

  const scheduleHistoryRefresh = useCallback((delay = 100) => {
    if (pendingQueueAppendRef.current) {
      scheduleAtomicRecovery()
      return
    }
    if (historyRefreshTimeoutRef.current !== null) window.clearTimeout(historyRefreshTimeoutRef.current)
    historyRefreshTimeoutRef.current = window.setTimeout(() => {
      historyRefreshTimeoutRef.current = null
      void fetchHistory('reconcile')
    }, delay)
  }, [fetchHistory, scheduleAtomicRecovery])

  const subscribeRealtime = useCallback(() => {
    let unsubscribe = () => {}
    unsubscribe = webUiRealtime.subscribeSession(sessionId, {
      onOpen: () => {
        setConnectionState('connected')
        setReconnectCountdown(0)
        setStateUnavailableReason(null)
        if (historyBootstrapStartedRef.current) {
          reconnectAwaitingStateRef.current = true
          noteConnectionRestored(sessionId)
          return
        }
        historyBootstrapStartedRef.current = true
        void fetchHistory('bootstrap').then((sessionExists) => {
          if (sessionExists) return
          unsubscribe()
          setConnectionState('disconnected')
        })
      },
      onStatus: (status, retryInSeconds) => {
        setConnectionState(status)
        setReconnectCountdown(retryInSeconds || 0)
      },
      onMessage: data => {
        try {
        if (data.type === 'error' && data.code === SESSION_STATE_UNAVAILABLE) {
          setStateUnavailableReason(typeof data.message === 'string' && data.message.trim() ? data.message.trim() : '')
          return
        }
        if (data.type === 'session-event' && data.event?.type === 'session-control-feedback') {
          const feedback = parseSessionControlFeedback(data.event.feedback)
          if (!feedback || data.event.requestId !== lastControlIdRef.current) return
          setControlFeedback(feedback)
          if (feedback.status === 'accepted' && pendingControlRef.current) {
            window.clearTimeout(pendingControlRef.current.timer)
            if (feedback.action === 'continue' && !sessionBusyRef.current || feedback.action === 'stop' && sessionBusyRef.current) pendingControlRef.current.accepted = true
            else clearPendingControl()
          } else clearPendingControl()
          return
        }
        if (data.type === 'session-state') {
          historyStateEventVersionRef.current += 1
          const hadSessionState = sessionStateInitializedRef.current
          const previousQueueLength = sessionQueueLengthRef.current
          const previousMessageCount = sessionMessageCountRef.current
          const previousHistoryVersion = sessionHistoryVersionRef.current
          const nextQueueLength = typeof data.session?.queueLength === 'number' ? data.session.queueLength : 0
          const nextMessageCount = typeof data.session?.messageCount === 'number' ? data.session.messageCount : 0
          const nextHistoryVersion = typeof data.session?.historyVersion === 'number' ? data.session.historyVersion : 0
          setSessionMissing(false)
          applySessionState(data.session)
          if (!hadSessionState) return
          if (!fullHistoryLoadedRef.current) {
            if (reconnectAwaitingStateRef.current && historyInFlightRef.current === null) scheduleHistoryRefresh()
            return
          }
          if (nextQueueLength !== previousQueueLength
            || (nextQueueLength === 0 && queuedMessagesRef.current.length > 0)) {
            queueRefreshNeededRef.current = true
          }
          if (reconnectAwaitingStateRef.current
            || windowedHistoryRef.current && sessionLatestSeqRef.current > latestCommittedSeqRef.current
            || nextMessageCount !== previousMessageCount
            || nextHistoryVersion !== previousHistoryVersion
            || queueRefreshNeededRef.current) {
            if (pendingQueueAppendRef.current) scheduleAtomicRecovery()
            else scheduleHistoryRefresh()
          }
          return
        }

        if (data.type === 'session-deleted') {
          archiveRequestRef.current?.abort()
          dispatchTimeline({ type: 'archive-reset' })
          historyRequestGateRef.current.invalidate()
          historyAbortControllerRef.current?.abort()
          historyAbortControllerRef.current = null
          historyInFlightRef.current = null
          historyTrailingRefreshRef.current = false
          historyEventsRef.current = []
          if (historyRefreshTimeoutRef.current !== null) {
            window.clearTimeout(historyRefreshTimeoutRef.current)
            historyRefreshTimeoutRef.current = null
          }
          setSessionMissing(true)
          forgetSessionSends(sessionId)
          setToolCallActivity(undefined)
          setSessionBusy(false)
          setSessionQueueLength(0)
          setQueuedMessages([])
          setMessages([])
          setPersistentMemorySnapshot('')
          setMemorySize(null)
          clearStreamingAssistantDraft()
          setHistoryLoaded(true)
          lastKnownTimestampRef.current = 0
          sessionBusyRef.current = false
          sessionQueueLengthRef.current = 0
          sessionMessageCountRef.current = 0
          sessionHistoryVersionRef.current = 0
          representedMessageCountRef.current = 0
          representedHistoryVersionRef.current = 0
          latestCommittedSeqRef.current = 0
          hasTrustedHistoryFrontierRef.current = false
          fullHistoryLoadedRef.current = true
          setIsFullHistoryLoaded(true)
          queuedMessagesRef.current = []
          pendingQueueAppendRef.current = null
          atomicRecoveryScheduledRef.current = false
          unsubscribe()
          setConnectionState('disconnected')
          return
        }

        if (data.type === 'model-stream-snapshot') {
          historyModelStreamEventVersionRef.current += 1
          const next = applyModelStreamSnapshot(data.draft || null)
          streamingAssistantDraftRef.current = next
          setStreamingAssistantDraft(next)
          return
        }

        if (data.type === 'session-event') {
          if (data.event?.type === 'tool-call-snapshot' || data.event?.type === 'tool-call-state') {
            setToolCallActivity(previous => applyToolCallActivity(previous, data.event as ToolCallActivityEvent))
            return
          }
          const sessionEvent = data.event as SessionStreamEvent
          if (sessionEvent.type === 'model-stream-reset') {
            historyModelStreamEventVersionRef.current += 1
            const next = applyModelStreamEvent(streamingAssistantDraftRef.current, sessionEvent)
            streamingAssistantDraftRef.current = next
            setStreamingAssistantDraft(next)
          } else if (sessionEvent.type === 'model-stream-update') {
            historyModelStreamEventVersionRef.current += 1
            const next = applyModelStreamEvent(streamingAssistantDraftRef.current, sessionEvent)
            streamingAssistantDraftRef.current = next
            setStreamingAssistantDraft(next)
          } else if (sessionEvent.type === 'toolscript-progress' && sessionEvent.toolUseId) {
            setToolScriptProgress(prev => ({
              ...prev,
              [sessionEvent.toolUseId!]: sessionEvent.subCalls || [],
            }))
          }
          return
        }

        if (data.type === 'history-append') {
          const incomingMessages = Array.isArray(data.messages) ? data.messages as Message[] : []
          const seqs = incomingMessages.map(message => message.__meta?.seq).filter((seq): seq is number => Number.isSafeInteger(seq))
          const startSeq = seqs.length ? Math.min(...seqs) : 0
          const endSeq = seqs.length ? Math.max(...seqs) : 0
          const historyVersion = Number.isSafeInteger(data.historyVersion) ? data.historyVersion : 0
          if (historyVersion === representedHistoryVersionRef.current && hasTrustedHistoryFrontierRef.current && endSeq > 0 && endSeq <= latestCommittedSeqRef.current) return
          let batchFrontier = latestCommittedSeqRef.current
          let batchHasGap = false
          if (hasTrustedHistoryFrontierRef.current) {
            for (const seq of [...new Set(seqs)].sort((left, right) => left - right)) {
              const next = advanceHistorySeqFrontier(batchFrontier, seq)
              batchFrontier = next.latestSeq
              batchHasGap ||= next.gapDetected
            }
          }
          // A new history version means earlier rows were rewritten (compaction, or an audio
          // budget marker on an older clip): appending alone would leave them stale.
          const stateMatches = historyVersion === sessionHistoryVersionRef.current
            && historyVersion === representedHistoryVersionRef.current
            && data.messageCount === sessionMessageCountRef.current
            && data.queueLength === sessionQueueLengthRef.current
          if (!stateMatches || batchHasGap || pendingQueueAppendRef.current || historyInFlightRef.current?.sessionId === sessionId) {
            const existing = pendingQueueAppendRef.current
            pendingQueueAppendRef.current = existing && existing.historyVersion === historyVersion
              ? { historyVersion, startSeq: Math.min(existing.startSeq, startSeq), endSeq: Math.max(existing.endSeq, endSeq) }
              : { historyVersion, startSeq, endSeq }
            historyGapDetectedRef.current = true
            queueRefreshNeededRef.current = true
            scheduleAtomicRecovery()
            return
          }
          dispatchTimeline({
            type: 'atomic',
            archiveMessages: incomingMessages,
            following: following.current,
            messages: currentMessages => {
              const merged = mergeHistoryMessages(currentMessages, incomingMessages)
              representedMessageCountRef.current = countCommittedHistoryMessages(merged)
              return merged
            },
            queuedMessages: Array.isArray(data.queuedMessages) ? data.queuedMessages : [],
          })
          queuedMessagesRef.current = Array.isArray(data.queuedMessages) ? data.queuedMessages : []
          for (const message of incomingMessages) {
            const clientMessageId = getClientMessageId(message)
            if (clientMessageId) pendingSentMessageIdsRef.current.delete(clientMessageId)
          }
          representedHistoryVersionRef.current = historyVersion
          latestCommittedSeqRef.current = hasTrustedHistoryFrontierRef.current ? batchFrontier : Math.max(latestCommittedSeqRef.current, endSeq)
          hasTrustedHistoryFrontierRef.current = endSeq > 0 || hasTrustedHistoryFrontierRef.current
          queueRefreshNeededRef.current = false
          historyGapDetectedRef.current = false
          return
        }

        if (data.type === 'message') {
          const incomingMessage = data.message as Message
          const pendingQueueAppend = pendingQueueAppendRef.current
          if (pendingQueueAppend && Number.isSafeInteger(incomingMessage.__meta?.seq)
            && (incomingMessage.__meta?.seq as number) >= pendingQueueAppend.startSeq) {
            historyGapDetectedRef.current = true
            scheduleAtomicRecovery()
            return
          }
          const msgTimestamp = data.message.__meta?.timestamp
          const isCommandResponse = data.message.__meta?.isCommandResponse
          const isUpdateExisting = data.message.__meta?.updateExisting

          if (data.message.role === 'model') {
            const next = reconcileCommittedModelDraft(streamingAssistantDraftRef.current, incomingMessage)
            if (next !== streamingAssistantDraftRef.current) {
              streamingAssistantDraftRef.current = next
              setStreamingAssistantDraft(next)
            }
          }

          if (sessionQueueLengthRef.current > 0 || queuedMessagesRef.current.length > 0) {
            queueRefreshNeededRef.current = true
            scheduleHistoryRefresh()
          }

          const hasStableIdentity = hasStableHistoryIdentity(incomingMessage)
          if (!isCommandResponse && !isUpdateExisting && !hasStableIdentity
            && msgTimestamp && msgTimestamp <= lastKnownTimestampRef.current) {
            return
          }

          const clientMessageId = getClientMessageId(incomingMessage)
          if (clientMessageId) pendingSentMessageIdsRef.current.delete(clientMessageId)
          historyEventVersionRef.current += 1
          if (historyAbortControllerRef.current) {
            historyEventsRef.current.push({
              version: historyEventVersionRef.current,
              message: incomingMessage,
            })
          }

          if (fullHistoryLoadedRef.current && !isCommandResponse && !isUpdateExisting) {
            const frontier = advanceHistorySeqFrontier(latestCommittedSeqRef.current, incomingMessage.__meta?.seq)
            latestCommittedSeqRef.current = frontier.latestSeq
            if (frontier.gapDetected) historyGapDetectedRef.current = true
          }

          setMessages(prev => {
            const beforeCount = countCommittedHistoryMessages(prev)
            const next = reconcileHistoryMessage(prev, incomingMessage)
            representedMessageCountRef.current += countCommittedHistoryMessages(next) - beforeCount
            return next
          }, [incomingMessage])

          if (fullHistoryLoadedRef.current && historyGapDetectedRef.current) scheduleHistoryRefresh()

          if (msgTimestamp && !isCommandResponse && !isUpdateExisting) {
            lastKnownTimestampRef.current = Math.max(lastKnownTimestampRef.current, msgTimestamp)
          }

          // Clean up toolscript progress when tool response message arrives
          if (data.message.role === 'tool') {
            const responseIds = (data.message.parts || [])
              .filter((p: MessagePart) => p.functionResponse)
              .map((p: MessagePart) => p.functionResponse!.tool_use_id)
              .filter(Boolean) as string[]
            if (responseIds.length > 0) {
              setToolScriptProgress(prev => {
                const hasMatch = responseIds.some(id => prev[id])
                if (!hasMatch) return prev
                const next = { ...prev }
                for (const id of responseIds) {
                  delete next[id]
                }
                return next
              })
            }
          }
        }
        } catch (e) {
          console.error('Failed to process realtime message:', e)
        }
      },
    })
    return unsubscribe
  }, [applySessionState, clearStreamingAssistantDraft, clearPendingControl, fetchHistory, following, scheduleAtomicRecovery, scheduleHistoryRefresh, sessionId])

  useEffect(() => {
    setStateUnavailableReason(null)
    const unsubscribe = subscribeRealtime()

    return () => {
      unsubscribe()
      if (historyRefreshTimeoutRef.current !== null) {
        window.clearTimeout(historyRefreshTimeoutRef.current)
        historyRefreshTimeoutRef.current = null
      }
      historyRequestGateRef.current.invalidate()
      historyAbortControllerRef.current?.abort()
      historyAbortControllerRef.current = null
      historyInFlightRef.current = null
      historyTrailingRefreshRef.current = false
    }
  }, [subscribeRealtime])

  const sendSessionCommand = useCallback(async (command: string): Promise<boolean> => {
    if (sessionMissing) return false
    const action = getSessionControlAction(command)
    if (isMember()) {
      if (command !== '/stop' && command !== '/continue') return false
      try {
        const result = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}${command}`, { method: 'POST' })
        if (result.ok) { setControlFeedback(null); return true }
        throw new Error(t('chat.control.commandFailed', { status: result.status }))
      } catch (error) {
        if (action) setControlFeedback({ action, status: 'error', message: t('chat.control.notConfirmed'), details: String(error) })
        return false
      }
    }
    if (pendingControlRef.current && action !== 'stop') return false
    const id = globalThis.crypto?.randomUUID?.() || `control-${Date.now()}-${Math.random().toString(36).slice(2)}`
    if (action) {
      clearPendingControl()
      lastControlIdRef.current = id
      const timer = window.setTimeout(() => {
        if (pendingControlRef.current?.id !== id) return
        clearPendingControl()
        setControlFeedback({ action, status: 'error', message: t('chat.control.notConfirmed'), details: t('chat.control.checkState') })
      }, 30000)
      pendingControlRef.current = { id, action, timer, accepted: false, queuedAtStart: sessionQueueLengthRef.current }
      setPendingControl(action)
      setControlFeedback(null)
    }
    try {
      const response = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/message`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: command, ...(action ? { controlRequestId: id } : {}) }),
      })
      if (!response.ok) {
        const data = await response.json().catch(() => ({}))
        throw new Error(data?.error || t('chat.control.commandFailed', { status: response.status }))
      }
      return true
    } catch (error) {
      if (action && pendingControlRef.current?.id === id) {
        clearPendingControl()
        setControlFeedback({ action, status: 'error', message: t('chat.control.notConfirmed'), details: error instanceof Error ? error.message.slice(0, 4096) : t('chat.control.requestFailed') })
      }
      return false
    }
  }, [clearPendingControl, sessionId, sessionMissing])

  const sendMessage = useCallback(async ({ text, attachments, delivery = 'now', clientMessageId: givenClientMessageId }: { text: string; attachments: Array<{ ref: string; file: File }>; delivery?: SendDelivery; clientMessageId?: string }): Promise<SendResult> => {
    if (sessionMissing || (!text.trim() && attachments.length === 0) || loading) return { accepted: false }
    if (!webUiIdentityMode && !isMember() && attachments.length === 0 && getSessionControlAction(text)) return { accepted: await sendSessionCommand(text.trim()) }

    setControlFeedback(null)
    setLoading(true)

    const userMessage = text.trim()
    const isSlashCommand = isKnownCommand(userMessage)
    const files = [...attachments]
    const sendTimestamp = Date.now()
    const clientMessageId = givenClientMessageId || newClientMessageId()

    const parts: any[] = []
    let messageText = userMessage
    let requestText = userMessage
    let uploadedFiles
    try {
      uploadedFiles = await uploadReferencedFiles(files, `${API_BASE_PATH}/upload`, fetch, webUiIdentityMode || isMember() ? sessionId : undefined)
    } catch (err) {
      console.error('File upload failed:', err)
      setLoading(false)
      // The composer keeps the draft and explains the failure next to it.
      return { accepted: false, failure: classifySendError(err) }
    }

    const attachmentDisplays = uploadedFiles.map(file => ({
      ref: file.ref,
      name: file.filename,
      mimeType: file.mimeType,
      size: file.size,
      kind: isImageInput(file.mimeType, files.find(item => item.ref === file.ref)?.file.size ?? 0) ? 'image' : 'file',
    } as const))

    if (requestText) {
      parts.push({ text: requestText })
    }

    const previewParts = buildReferencedAttachmentParts(messageText, attachmentDisplays, createPreviewImages(files, uploadedFiles))
    for (const part of previewParts) {
      const url = (part as MessagePart).inlineData?.url
      if (url) previewUrlsRef.current.add(url)
    }
    const author = findOwnAuthor(messagesRef.current)

    const held = isHeldDelivery(delivery) && !isSlashCommand
    const appendOptimistic = !isSlashCommand && !held
      && shouldAppendOptimisticMessage(sessionBusyRef.current, sessionQueueLengthRef.current)
    if (appendOptimistic) {
      pendingSentMessageIdsRef.current.add(clientMessageId)
      setMessages(prev => [...prev, buildOptimisticUserMessage({
        clientMessageId,
        parts: previewParts,
        timestamp: sendTimestamp,
        author,
      })])
    } else if (!isSlashCommand) {
      pendingSentMessageIdsRef.current.add(clientMessageId)
      setLocalQueuedSends(prev => [...prev, buildOptimisticUserMessage({
        clientMessageId,
        parts: previewParts,
        timestamp: sendTimestamp,
        queued: true,
        author,
        ...(held ? { delivery } : {}),
      })])
    }

    let opened: { openSessionId: string; openParentSessionId: string | null; openAgentId: string | null } | undefined
    try {
      const posted = await postReferencedMessage(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/message`, {
          parts,
          uploadedFiles: toLegacyUploadedFiles(uploadedFiles),
          ...(!isSlashCommand ? { clientMessageId } : {}),
          ...(held ? { delivery } : {}),
      }) as { openSessionId?: unknown; openParentSessionId?: unknown; openAgentId?: unknown } | null
      if (isSlashCommand && typeof posted?.openSessionId === 'string')
        opened = {
          openSessionId: posted.openSessionId,
          openParentSessionId: typeof posted.openParentSessionId === 'string' ? posted.openParentSessionId : null,
          openAgentId: typeof posted.openAgentId === 'string' ? posted.openAgentId : null,
        }
      if (!appendOptimistic && !isSlashCommand) {
        acceptedLocalQueueRef.current.set(clientMessageId, queuedMessagesRef.current)
        queueRefreshNeededRef.current = true
        scheduleHistoryRefresh()
      }
    } catch (e) {
      console.error('Failed to send message:', e)
      // The Agent was frozen for a transfer after this page last read it: say so, and read the
      // Agents again so the composer shows the frozen state with Unfreeze.
      const frozen = e instanceof MessageSendError && e.code === 'agent_frozen'
      if (frozen) notifyAgentsChanged()
      pendingSentMessageIdsRef.current.delete(clientMessageId)
      acceptedLocalQueueRef.current.delete(clientMessageId)
      setLocalQueuedSends(prev => prev.filter(message => getClientMessageId(message) !== clientMessageId))
      setMessages(prev => {
          const hasReconciledRow = prev.some(message => (
            !message.__meta?.optimistic
            && getClientMessageId(message) === clientMessageId
          ))
          const hasPendingOptimisticRow = prev.some(message => (
            message.__meta?.optimistic
            && getClientMessageId(message) === clientMessageId
          ))
          if (appendOptimistic && (hasReconciledRow || !hasPendingOptimisticRow)) return prev
          const withoutPreview = prev.filter(message => !(
            message.__meta?.optimistic
            && getClientMessageId(message) === clientMessageId
          ))
          // A frozen Agent explains itself in the timeline; other failures show at the composer.
          return frozen ? [...withoutPreview, createLocalSessionNotice(t('chat.send.notSent'), t('chat.send.draftKept'), t('agentCreation.frozen'))] : withoutPreview
      })
      setLoading(false)
      return { accepted: false, ...(frozen ? {} : { failure: classifySendError(e, isSlashCommand ? undefined : clientMessageId) }) }
    }

    setLoading(false)
    return { accepted: true, ...opened }
  }, [loading, scheduleHistoryRefresh, sendSessionCommand, sessionId, sessionMissing, webUiIdentityMode])


  /** Changes the delivery of, or removes, one of the user's queued messages; the queue then refreshes. */
  const changeQueuedMessage = useCallback(async (clientMessageId: string, delivery: SendDelivery | null) => {
    const path = `${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(clientMessageId)}`
    try {
      const response = await fetch(path, delivery
        ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ delivery }) }
        : { method: 'DELETE' })
      if (!response.ok) {
        const data = await response.json().catch(() => ({}))
        if (response.status === 409) {
          if (data.code === 'QUEUED_MESSAGE_DISPATCHED') throw new Error(t('chat.queue.alreadyDispatched'))
          return // Gone: the refresh below shows the canonical row.
        }
        throw new Error(data?.error || t('chat.queue.changeFailedStatus', { status: response.status }))
      }
    } catch (error) {
      setMessages(prev => [...prev, createLocalSessionNotice(t('chat.queue.changeFailed'), (error instanceof Error && error.message) || t('chat.queue.changeFailedStatus', { status: 0 }))])
    } finally {
      queueRefreshNeededRef.current = true
      scheduleHistoryRefresh()
    }
  }, [scheduleHistoryRefresh, sessionId])

  // Confirmed settings do not advance history/runtime authority or invalidate an active draft.
  const mergeConfirmedSettings = useCallback((settings: ConfirmedSessionSettings) => {
    setSessionRecord(previous => ({ ...(previous || { id: sessionId }), ...settings }))
  }, [sessionId])

  const changeAcpSelection = useCallback(async (field: AcpField, value: string | null, signal: AbortSignal) => {
    const response = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/acp-model`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [field]: value }), signal,
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(data?.error || t('chat.error.updateModelStatus', { status: response.status }))
    signal.throwIfAborted()
    // A live update since the click owns the latest gauges, option set and pending state.
    setSessionRecord(previous => previous && previous.externalRuntime === sessionRecord?.externalRuntime
      ? { ...previous, externalRuntime: data.session.externalRuntime } : previous)
  }, [sessionId, sessionRecord?.externalRuntime])

  const retryEarlierHistory = useCallback(() => {
    setEarlierHistoryError(false)
    setContextHistoryError(null)
    setContextHistoryRetry(revision => revision + 1)
    return fetchHistory('full')
  }, [fetchHistory])

  useEffect(() => {
    if (windowedHistoryRef.current || historyMode !== 'continuous' || connectionState !== 'connected' || sessionMissing || archivePage.loading) return
    if (archiveSnapshotRevisionRef.current === historySnapshotRevision) return
    archiveSnapshotRevisionRef.current = historySnapshotRevision
    // A reader away from the end pages to newer rows; they would push out the ones being read.
    if (timelineState.archive?.hasLater) return
    void loadArchivePage(archiveMessagesRef.current.length ? 'later' : 'initial')
  }, [historyMode, connectionState, historySnapshotRevision, loadArchivePage, sessionMissing, archivePage.loading])

  useEffect(() => () => { archiveRequestRef.current?.abort() }, [sessionId])

  const continuousMessages = useMemo(() => {
    // A bootstrap tail cannot prove absence in its unloaded active prefix.
    // Wait for that authority before publishing originals, including on remount.
    const committed = windowed ? windowed.rows : prepared?.windowedHistory ? messages.filter(isRawHistoryMessage)
      : isFullHistoryLoaded ? projectContinuousHistory(archiveRows, messages,
      resolvedContext.cache === blockExpansionCache ? resolvedContext.blocks : new Map()) : []
    const canonicalClientIds = new Set(committed.map(getClientMessageId).filter(Boolean))
    return [...committed, ...messages.filter(message => message.__meta?.temporary
      && (!getClientMessageId(message) || !canonicalClientIds.has(getClientMessageId(message))))]
  }, [blockExpansionCache, isFullHistoryLoaded, messages, prepared, resolvedContext, archiveRows, windowed])

  const pendingSendQueue = useMemo(() => projectPendingSendQueue({ messages, serverQueue: queuedMessages, localQueue: localQueuedSends, queueLength: sessionQueueLength }),
    [localQueuedSends, messages, queuedMessages, sessionQueueLength])

  const loadedWindow = windowed ?? archive
  const page = useMemo(() => {
    // A page around a chosen message is on its way: the reader isn't at the latest one.
    const anchoring = !windowed && (archivePage.loading || archivePage.error)
      && (archivePage.direction === 'around' || archivePage.direction === 'initial' && initialArchiveSeq !== undefined)
    return { ...archivePage, hasEarlier: !!loadedWindow?.hasEarlier, hasLater: !!loadedWindow?.hasLater || anchoring }
  }, [archivePage, initialArchiveSeq, loadedWindow?.hasEarlier, loadedWindow?.hasLater, !windowed])

  return {
    continuousMessages,
    windowedHistory: !!windowed || !!prepared?.windowedHistory,
    continuousHistoryReady: isFullHistoryLoaded && (windowed ? !(archivePage.loading && archivePage.direction === 'initial')
      : !prepared?.windowedHistory && resolvedContext.cache === blockExpansionCache && resolvedContext.key === contextDemandKey),
    archivePage: page,
    loadArchivePage,
    messages,
    queuedMessages: pendingSendQueue.queuedMessages,
    queueFooterCount: pendingSendQueue.footerCount,
    queuedOmitted: pendingSendQueue.omittedCount,
    pendingSend: pendingSendQueue.pendingSendIds.size > 0,
    sessionRecord,
    sessionMissing,
    sessionBusy,
    sessionQueueLength,
    pendingControl,
    controlFeedback,
    persistentMemorySnapshot,
    memorySize,
    streamingAssistantDraft,
    toolScriptProgress,
    toolCallActivity,
    historyLoaded,
    isFullHistoryLoaded,
    earlierHistoryError: earlierHistoryError || contextHistoryError === contextDemandKey,
    connectionState,
    reconnectCountdown,
    stateUnavailableReason,
    loading,
    retryEarlierHistory,
    sendMessage,
    sendSessionCommand,
    changeQueuedMessage,
    mergeConfirmedSettings,
    changeAcpSelection,
  }
}
