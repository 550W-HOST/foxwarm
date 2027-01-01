import { isMember } from '../memberAccess'
import { useLiveEntry } from './LiveCalls'
import { isExternalRuntime, type ExternalRuntime, type SessionRuntimeKind } from '../agentCreation'
import ComposerVoiceButton from './ComposerVoiceButton'
import AcpModelPicker, { type ChangeAcpSelection } from './AcpModelPicker'
import { BEFORE_UPDATE_RELOAD } from '../updateReload'
import { useMobileChatViewport } from '../chatPreferences'
import { memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode, Ref } from 'react'
import type { QuoteReference } from '../messageQuote'
import { noteText, readNotes, removeNotes, serializeNotes, useNotes } from '../docNotes'
import ComposerNotes from './ComposerNotes'
import { ArrowUp, BellOff, ChevronUp, Hourglass, Paperclip, Plus, Square } from 'lucide-react'
import { API_BASE_PATH } from '../config'
import { loadPageOnce } from '../modelOptionsLoader'
import {
  createMessageAttachmentDrafts,
  getMessageAttachmentFile,
  noteMessageAttachmentRefs,
  removeMessageAttachmentDraft,
  setMessageAttachmentFile,
} from '../messageAttachmentDrafts'
import { sendFailureText, type SendResult } from '../sendFailure'
import { isKnownCommand } from '../commandIngress'
import { pendingQueue, type ComposerMessage } from '../pendingQueue'
import PendingMessages from './PendingMessages'
import { beginSubmission, finishSubmission, getSessionSendState, noteDraftChange, registerLiveComposer, releaseConfirmedFiles, restoreSubmittedFiles, restoreToEmptyStoredDraft, restoreToStoredDraft, useSessionSendState } from '../composerSubmissions'
import {
  applySlashCommandSuggestion,
  defaultSlashSuggestionIndex,
  isSlashCommandComplete,
  slashEnterRunsCommand,
  getSlashCommandCompletion,
  type SlashCommandOption,
  type SlashCommandSuggestion,
} from './chatShared'
import { ModelSelector, type ModelOption, type ModelDefaults } from './ModelPicker'
import type { ChildPolicyChainEntry } from './childModelState'
import ComposerMentionMenu, { MENTION_LIST_ID, mentionRowId } from './ComposerMentionMenu'
import ComposerMenu from './ComposerMenu'
import { useComposerMentions, type MentionFiles } from './useComposerMentions'
import type { MentionTrigger } from '../composerMentions'
import InlineComposerEditor, { type DraftEdit, type InlineComposerEditorHandle } from './InlineComposerEditor'
import NodePicker from './NodePicker'
import ComposerAttachmentGrid from './ComposerAttachmentGrid'
import { shouldShowImageInputHint } from '../imageInputSupport'
import { shouldShowAudioInputHint } from '../audioInputSupport'
import { isImeComposing, isSendKey, sendShortcutLabel } from '../sendKey'
import { deliveryForSendKey, deliveryShortcutLabel, type SendDelivery } from '../sendDelivery'
import ContextMenu, { type ContextMenuEntry } from './ContextMenu'
import FrozenAgentLine from './FrozenAgentLine'
import { useAgentFrozen, useFrozenRecheck } from '../agentTransfers'
import {
  getPlainComposerDraftText,
  isEmptyDraft,
  loadComposerDraft,
  makeComposerDraft,
  makePlainComposerDraft,
  notifiedSessions,
  persistComposerDraft,
  prependSubmittedDraft,
  removeSubmittedDraft,
  serializeComposerDraft,
  type ComposerDraft,
  type ComposerAttachmentSegment,
} from '../composerDraft'
import { useI18n } from '../i18n/react'
import { loadCommandCopy, localizeCommands, type CommandCopy } from '../i18n/commandCopy'
import { tooltip } from '../tooltip'

export type InsertQuote = (reference: QuoteReference, text: string) => void

interface ChatComposerProps {
  compactModelSelector?: boolean
  /** The chat is narrow enough that the Node button shows master by its icon only. */
  compactNodePicker?: boolean
  sessionId: string
  sessionRuntime?: SessionRuntimeKind
  /** Product label of an external runtime, for example Claude Code. */
  externalRuntimeLabel?: string | null
  externalRuntime?: ExternalRuntime
  onChangeAcpSelection?: ChangeAcpSelection
  webUiIdentityMode?: boolean
  /** Simple mode: no model, Node or delivery choices, and plain copy. */
  simple?: boolean
  currentNode?: string | null
  onChangeNode?: (nodeId: string, signal: AbortSignal) => Promise<void>
  sessionMissing: boolean
  /** The Agent that owns the Session now (it can differ from an old link's ID after a move); null until known. */
  ownerAgent?: string | null
  hasMessage: (id: string) => boolean
  stopPending?: boolean
  sessionRunning?: boolean
  onStop?: () => void
  asrAvailable: boolean
  modelOptions: ModelOption[]
  modelDefaults?: ModelDefaults
  currentModelKey?: string
  sessionModel?: string | null
  defaultModelKey?: string
  childModelDefault?: string | null
  childModelPolicySource?: 'explicit' | 'global' | 'follow-parent'
  childPolicyChain?: ChildPolicyChainEntry[]
  effectiveChildModelKey?: string
  effort?: string | null
  effectiveEffort?: string
  effortAllowed?: string[]
  effortDefault?: string | null
  childEffortDefault?: string | null
  effectiveChildEffort?: string
  childEffortAllowed?: string[]
  childModelEffortDefault?: string | null
  modelBusy?: boolean
  modelsRefreshing?: boolean
  modelError?: string | null
  onChangeModel: (model: string | null) => Promise<void>
  onChangeChildModel: (model: string | null) => Promise<void>
  onChangeEffort: (effort: string | null) => Promise<void>
  onChangeChildEffort: (effort: string | null) => Promise<void>
  onRefreshModels: () => void
  onOpenModelSettings: () => void
  sendKeyMode?: 'modEnter' | 'enter'
  onHeightChange?: (height: number) => void
  /** Pinned content above the input, such as the open-question dock. */
  aboveInput?: ReactNode
  /** The Session is waiting on a question, so a sent message answers it. */
  answersQuestion?: boolean
  /** Out of sight with its draft kept, while something else takes its place. It takes no dropped files. */
  hidden?: boolean
  onSend: (payload: ComposerMessage) => Promise<SendResult>
  /** Receives the function that puts a quote at the draft's caret and moves the focus there. */
  insertQuoteRef?: Ref<InsertQuote>
  /** Opens the Node choices from the phone's Session menu. */
  openNodePickerRef?: Ref<() => void>
  /** Where the @ menu lists files; null when this viewer or Session has none. */
  mentionFiles?: MentionFiles | null
  /** Shows the message or summary a quote in the draft came from. */
  onOpenQuote?: (reference: QuoteReference) => void
  /** Offers the delivery choices (without waking, when idle) beside Send. */
  sendDeliveryChoices?: boolean
  onCreateStreamingTranscriber: (options: {
    signal: AbortSignal
    draftText: string
    onPartial: (text: string) => void
    onFinal: (text: string) => void
    onError: (message: string) => void
    onDebug: (message: string) => void
  }) => Promise<{
    sendAudioChunk: (chunk: ArrayBuffer) => void
    stop: () => void
    cancel: () => void
  }>
}

/** CSS px between the header and the bottom of the Chat below which the input can't keep its usual layout under an open request. */
const LINE_COMPOSER_ROOM = 300

const ChatComposer = memo(function ChatComposer({
  sessionRuntime,
  externalRuntimeLabel,
  externalRuntime,
  onChangeAcpSelection,
  compactModelSelector,
  compactNodePicker,
  sessionId,
  webUiIdentityMode = false,
  simple = false,
  currentNode,
  onChangeNode,
  sessionMissing,
  ownerAgent,
  hasMessage,
  stopPending = false,
  sessionRunning = false,
  onStop,
  asrAvailable,
  modelOptions,
  modelDefaults,
  currentModelKey,
  sessionModel,
  defaultModelKey,
  childModelDefault,
  childModelPolicySource,
  childPolicyChain,
  effectiveChildModelKey,
  effort,
  effectiveEffort,
  effortAllowed,
  effortDefault,
  childEffortDefault,
  effectiveChildEffort,
  childEffortAllowed,
  childModelEffortDefault,
  modelBusy = false,
  modelsRefreshing = false,
  modelError,
  onChangeModel,
  onChangeChildModel,
  onChangeEffort,
  onChangeChildEffort,
  onRefreshModels,
  onOpenModelSettings,
  sendKeyMode = 'modEnter',
  onHeightChange,
  aboveInput,
  answersQuestion = false,
  hidden = false,
  onSend,
  insertQuoteRef,
  openNodePickerRef,
  mentionFiles = null,
  onOpenQuote,
  sendDeliveryChoices = false,
  onCreateStreamingTranscriber,
}: ChatComposerProps) {
  const { t } = useI18n()
  // The server refuses messages to a Session whose Agent is frozen for a transfer.
  const agent = ownerAgent ?? null
  const agentFrozen = useAgentFrozen(sessionMissing ? null : agent)
  // Simple mode's paused notice reads again on its own.
  useFrozenRecheck(agentFrozen && !simple)
  const queue = pendingQueue(sessionId)
  const pending = useSyncExternalStore(queue.subscribe, queue.snapshot)
  // Comments written on documents go with the next message (webui-document-notes).
  const notes = useNotes(sessionId)
  const unavailable = sessionMissing || agentFrozen || pending.denied
  const sendState = useSessionSendState(sessionId)
  const loading = sendState.sending
  const submit = useMemo(() => ({ current: onSend }), [queue])
  submit.current = onSend
  useEffect(() => {
    if (!sessionMissing) return queue.attach(message => submit.current(message))
  }, [queue, sessionMissing, submit])
  const loadedDraft = useMemo(() => {
    const draft = loadComposerDraft(sessionId)
    // Chips of the saved draft can come back by undo after they are removed: their refs stay taken.
    noteMessageAttachmentRefs(sessionId, draft.segments.flatMap(segment => segment.type === 'attachment' ? [segment.ref] : []))
    return draft
  }, [sessionId])
  const [draftState, setDraftState] = useState<{ sessionId: string; draft: ComposerDraft }>(() => ({ sessionId, draft: loadedDraft }))
  const draft = draftState.sessionId === sessionId ? draftState.draft : loadedDraft
  const [draftPersistenceError, setDraftPersistenceError] = useState<string | null>(null)
  const input = useMemo(() => serializeComposerDraft(draft), [draft])
  const plainInput = useMemo(() => getPlainComposerDraftText(draft), [draft])
  const [isDragging, setIsDragging] = useState(false)
  const [isRecordingAudio, setIsRecordingAudio] = useState(false)
  const [transcribingAudio, setTranscribingAudio] = useState(false)
  const [recordingLocked, setRecordingLocked] = useState(false)
  const live = useLiveEntry()
  const registerRecording = live?.registerRecording
  useEffect(() => recordingLocked ? registerRecording?.() : undefined, [recordingLocked, registerRecording])
  const [transcribeError, setTranscribeError] = useState<string | null>(null)
  const [serverCommands, setAvailableCommands] = useState<SlashCommandOption[]>([])
  const { locale } = useI18n()
  const [commandCopy, setCommandCopy] = useState<{ locale: string, copy: CommandCopy } | null>(null)
  useEffect(() => {
    let current = true
    void loadCommandCopy(locale)?.then(copy => { if (current) setCommandCopy({ locale, copy }) })
    return () => { current = false }
  }, [locale])
  const availableCommands = useMemo(
    () => localizeCommands(serverCommands, commandCopy?.locale === locale ? commandCopy.copy : null),
    [serverCommands, commandCopy, locale],
  )
  const [commandsLoading, setCommandsLoading] = useState(false)
  const [commandsError, setCommandsError] = useState<string | null>(null)
  // The highlight a user set (hover or arrow keys) for one exact text; any other text uses the default.
  const [slashChoice, setSlashChoice] = useState<{ query: string | null; index: number; chosen: boolean } | null>(null)
  const [dismissedSlashQuery, setDismissedSlashQuery] = useState<string | null>(null)

  const editorRef = useRef<InlineComposerEditorHandle>(null)
  useImperativeHandle(insertQuoteRef, () => (reference, text) => editorRef.current?.insertQuote(reference, text), [])
  const fileInputRef = useRef<HTMLInputElement>(null)
  const commandKeyDownRef = useRef<(event: KeyboardEvent) => boolean>(() => false)
  const draftRef = useRef(draft)
  draftRef.current = draft
  const slashMenuRef = useRef<HTMLDivElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const audioContextRef = useRef<AudioContext | null>(null)
  const audioSourceRef = useRef<MediaStreamAudioSourceNode | null>(null)
  const audioProcessorRef = useRef<ScriptProcessorNode | null>(null)
  const audioGainRef = useRef<GainNode | null>(null)
  const audioStreamRef = useRef<MediaStream | null>(null)
  const audioSampleRateRef = useRef<number>(16000)
  const recordingActiveRef = useRef(false)
  const audioChunkCountRef = useRef(0)
  const audioMaxPeakRef = useRef(0)
  const audioMaxRmsRef = useRef(0)
  const audioRmsSumRef = useRef(0)
  const pendingStreamingChunksRef = useRef<Int16Array[]>([])
  const streamingFlushTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const streamingSessionRef = useRef<{
    sendAudioChunk: (chunk: ArrayBuffer) => void
    stop: () => void
    cancel: () => void
  } | null>(null)
  const lastReportedHeightRef = useRef<number | null>(null)
  const submitInFlightRef = useRef(false)
  const sendFocusRef = useRef<{ origin: Element; accepted: boolean } | null>(null)
  const activeSessionIdRef = useRef(sessionId)
  activeSessionIdRef.current = sessionId
  const recordingAbortRef = useRef<AbortController | null>(null)
  const recordingGenerationRef = useRef(0)
  const recordingLockRef = useRef(false)
  const unlockRecording = useCallback((focus = false) => {
    recordingLockRef.current = false
    setRecordingLocked(false)
    editorRef.current?.endTranscription(focus)
  }, [])

  const persistDraftSafely = useCallback((targetSessionId: string, nextDraft: ComposerDraft) => {
    try {
      persistComposerDraft(targetSessionId, nextDraft)
      if (activeSessionIdRef.current === targetSessionId) setDraftPersistenceError(null)
      return true
    } catch (error) {
      console.error('Failed to persist composer draft:', error)
      if (activeSessionIdRef.current === targetSessionId) {
        setDraftPersistenceError(t('composer.draft.saveFailed'))
      }
      return false
    }
  }, [])

  useEffect(() => {
    const beforeReload = (event: Event) => {
      // Flush DOM/IME edits before persisting; the React draft can lag composition.
      const current = editorRef.current?.flushForSubmit() || draftRef.current
      const saved = persistDraftSafely(sessionId, current)
      // Text persistence cannot recover file bytes or an active capture/send.
      if (!saved || recordingLockRef.current
        || current.segments.some(segment => segment.type === 'attachment')) event.preventDefault()
    }
    window.addEventListener(BEFORE_UPDATE_RELOAD, beforeReload)
    return () => window.removeEventListener(BEFORE_UPDATE_RELOAD, beforeReload)
  }, [persistDraftSafely, sessionId])

  const commitDraft = useCallback((nextDraft: ComposerDraft, targetSessionId = sessionId) => {
    persistDraftSafely(targetSessionId, nextDraft)
    noteDraftChange(targetSessionId, nextDraft)
    if (activeSessionIdRef.current !== targetSessionId) return
    draftRef.current = nextDraft
    setDraftState({ sessionId: targetSessionId, draft: nextDraft })
  }, [persistDraftSafely, sessionId])

  useEffect(() => {
    let cancelled = false

    const fetchCommands = async () => {
      setCommandsLoading(true)
      setCommandsError(null)

      try {
        const commands = await loadPageOnce<SlashCommandOption[]>('webui:commands', async () => {
          const res = await fetch(`${API_BASE_PATH}/commands`)
          if (!res.ok) throw new Error(t('composer.commands.loadFailedStatus', { status: res.status }))
          const data = await res.json()
          return Array.isArray(data.commands) ? data.commands : []
        })
        if (!cancelled) {
          setAvailableCommands(commands)
        }
      } catch (e) {
        if (!cancelled) {
          console.error('Failed to fetch commands:', e)
          setCommandsError(e instanceof Error ? e.message : t('composer.commands.loadFailed'))
          setAvailableCommands([])
        }
      } finally {
        if (!cancelled) {
          setCommandsLoading(false)
        }
      }
    }

    if (!webUiIdentityMode && !isMember()) void fetchCommands()
    else { setAvailableCommands([]); setCommandsLoading(false); setCommandsError(null) }

    return () => {
      cancelled = true
    }
  }, [webUiIdentityMode])

  useEffect(() => {
    const savedDraft = loadedDraft
    draftRef.current = savedDraft
    setDraftState({ sessionId, draft: savedDraft })
    setDraftPersistenceError(null)
    setIsRecordingAudio(false)
    setTranscribingAudio(false)
    recordingGenerationRef.current += 1
    recordingLockRef.current = false
    setRecordingLocked(false)
    setTranscribeError(null)
    setDismissedSlashQuery(null)
    submitInFlightRef.current = false
    sendFocusRef.current = null
    const frame = requestAnimationFrame(() => {
      if (activeSessionIdRef.current === sessionId && draftRef.current === savedDraft) editorRef.current?.replaceDraft(savedDraft)
    })
    return () => cancelAnimationFrame(frame)
  }, [loadedDraft, sessionId])

  useEffect(() => {
    // Disabling the editor/Send can blur it to body. Only an actual departure
    // cancels the send's focus intent, including a click on a nonfocusable pane.
    const abandonSendFocus = (event: Event) => {
      const request = sendFocusRef.current
      if (request && (!(event.target instanceof Node) || !request.origin.contains(event.target))) {
        sendFocusRef.current = null
      }
    }
    const abandonOnWindowBlur = () => { sendFocusRef.current = null }
    document.addEventListener('pointerdown', abandonSendFocus, true)
    document.addEventListener('focusin', abandonSendFocus, true)
    window.addEventListener('blur', abandonOnWindowBlur)
    return () => {
      sendFocusRef.current = null
      document.removeEventListener('pointerdown', abandonSendFocus, true)
      document.removeEventListener('focusin', abandonSendFocus, true)
      window.removeEventListener('blur', abandonOnWindowBlur)
    }
  }, [])

  useEffect(() => {
    if (!sendFocusRef.current?.accepted || loading || sessionMissing || recordingLocked) return
    // Follow the committed editable state, not a frame that can precede React's
    // loading=false commit and try to focus a still-noneditable element.
    sendFocusRef.current = null
    editorRef.current?.focus()
  }, [draft, loading, recordingLocked, sessionId, sessionMissing])

  const cleanupRecording = useCallback(async () => {
    recordingActiveRef.current = false
    if (streamingFlushTimerRef.current) {
      clearInterval(streamingFlushTimerRef.current)
      streamingFlushTimerRef.current = null
    }
    audioProcessorRef.current?.disconnect()
    audioSourceRef.current?.disconnect()
    audioGainRef.current?.disconnect()
    audioStreamRef.current?.getTracks().forEach(track => track.stop())

    audioProcessorRef.current = null
    audioSourceRef.current = null
    audioGainRef.current = null
    audioStreamRef.current = null
    audioChunkCountRef.current = 0
    audioMaxPeakRef.current = 0
    audioMaxRmsRef.current = 0
    audioRmsSumRef.current = 0
    pendingStreamingChunksRef.current = []

    if (audioContextRef.current) {
      await audioContextRef.current.close().catch(() => {})
      audioContextRef.current = null
    }
  }, [])

  useEffect(() => {
    return () => {
      recordingGenerationRef.current += 1
      recordingAbortRef.current?.abort()
      recordingAbortRef.current = null
      streamingSessionRef.current?.cancel()
      streamingSessionRef.current = null
      void cleanupRecording()
    }
  }, [cleanupRecording, sessionId])

  useEffect(() => {
    const root = rootRef.current
    if (!root || !onHeightChange) return

    const reportHeight = () => {
      const nextHeight = Math.max(0, Math.round(root.getBoundingClientRect().height))
      if (lastReportedHeightRef.current === nextHeight) {
        return
      }
      lastReportedHeightRef.current = nextHeight
      onHeightChange(nextHeight)
    }

    reportHeight()

    const observer = new ResizeObserver(() => {
      reportHeight()
    })
    observer.observe(root)

    return () => {
      observer.disconnect()
    }
  }, [onHeightChange])

  // Between the header and the bottom of a low split pane, or over a keyboard with notices, an open
  // request and the usual input don't both fit; index.css then lays the input out in one row.
  useLayoutEffect(() => {
    const root = rootRef.current, area = root?.parentElement
    if (!root || !area) return
    const measure = () => {
      const header = parseFloat(getComputedStyle(root).getPropertyValue('--chat-mobile-header-height')) || 0
      if (area.clientHeight) root.toggleAttribute('data-composer-line', area.clientHeight - header < LINE_COMPOSER_ROOM)
    }
    // Its first report comes before the first paint, but after the Chat has its size.
    const observer = new ResizeObserver(measure)
    observer.observe(area)
    return () => observer.disconnect()
  }, [])

  const slashCompletion = useMemo(
    () => webUiIdentityMode || isMember() || plainInput === null ? null : getSlashCommandCompletion(plainInput, availableCommands),
    [availableCommands, webUiIdentityMode, plainInput],
  )
  const slashCommandSuggestions = slashCompletion?.suggestions || []
  const slashCommandHints = slashCompletion?.hints || []
  // A whole command runs on Enter when what is highlighted is that command (or nothing); Tab, or
  // Enter after choosing a suggestion with the arrow keys in this edit, applies the suggestion.
  const slashCommandComplete = useMemo(
    () => slashCompletion !== null && plainInput !== null && isSlashCommandComplete(plainInput, availableCommands),
    [availableCommands, plainInput, slashCompletion],
  )
  const ownChoice = slashChoice && slashChoice.query === plainInput && slashChoice.index < slashCommandSuggestions.length ? slashChoice : null
  const highlightedCommandIndex = ownChoice ? ownChoice.index : slashCompletion ? defaultSlashSuggestionIndex(slashCompletion, slashCommandComplete) : 0
  const suggestionChosen = !!ownChoice?.chosen
  const enterRunsCommand = !!slashCompletion && slashEnterRunsCommand(slashCompletion, slashCommandComplete, highlightedCommandIndex, suggestionChosen)
  const highlightSuggestion = useCallback((index: number, chosen: boolean) => setSlashChoice({ query: plainInput, index, chosen }), [plainInput])
  // A choice lasts for one text: any edit (even back to the same text) drops it.
  useEffect(() => { setSlashChoice(null) }, [plainInput])

  const showSlashCommandMenu = slashCompletion !== null && dismissedSlashQuery !== plainInput && (
    commandsLoading ||
    slashCommandSuggestions.length > 0 ||
    slashCommandHints.length > 0 ||
    !!commandsError
  )

  useEffect(() => {
    if (!showSlashCommandMenu) return
    const activeItem = slashMenuRef.current?.querySelector<HTMLElement>('[data-active="true"]')
    activeItem?.scrollIntoView({ block: 'nearest' })
  }, [showSlashCommandMenu, highlightedCommandIndex])

  const applySlashCommand = useCallback((suggestion: SlashCommandSuggestion) => {
    if (!slashCompletion || recordingLockRef.current) return

    const nextValue = applySlashCommandSuggestion(slashCompletion, suggestion)
    const nextDraft = makePlainComposerDraft(nextValue)
    commitDraft(nextDraft)
    editorRef.current?.replaceDraft(nextDraft, true)
    setSlashChoice(null)
    setDismissedSlashQuery(null)
  }, [commitDraft, slashCompletion])

  // The @ menu; a draft that is a slash command keeps its own.
  const [mention, setMention] = useState<MentionTrigger | null>(null)
  const mentionMenu = useComposerMentions({
    mention, sessionId, simple, models: modelOptions, files: mentionFiles,
    enabled: !webUiIdentityMode && slashCompletion === null,
    onQuery: useCallback(query => editorRef.current?.replaceMentionQuery(query), []),
    onPick: useCallback((reference, shown) => editorRef.current?.insertReference(reference, shown), []),
  })
  const mentionIndex = mentionMenu.open && mentionMenu.rows.length ? mentionMenu.index : -1
  useEffect(() => {
    const editor = rootRef.current?.querySelector('.foxwarm-chat-composer-form .foxwarm-chat-composer-textarea')
    if (!editor || mentionIndex < 0) return
    editor.setAttribute('aria-controls', MENTION_LIST_ID)
    editor.setAttribute('aria-activedescendant', mentionRowId(mentionIndex))
    return () => { editor.removeAttribute('aria-controls'); editor.removeAttribute('aria-activedescendant') }
  }, [mentionIndex])

  const attachmentSegments = useMemo(
    () => draft.segments.filter((segment): segment is ComposerAttachmentSegment => segment.type === 'attachment'),
    [draft],
  )
  const mobileUi = useMobileChatViewport()
  const [pendingCompositionText, setPendingCompositionText] = useState(false)
  const showStop = !pendingCompositionText && !!onStop && (sessionRunning || stopPending) && !input.trim() && attachmentSegments.length === 0 && !notes.length
  // With a draft the send position holds Send; Stop stays reachable as a small button beside it.
  const showSideStop = !showStop && !!onStop && (sessionRunning || stopPending)

  // Reattaching the same name, type and size leaves the draft unchanged; the count renders the
  // attachments again.
  const [, setAttachmentFileRevision] = useState(0)
  const reattachFile = useCallback((ref: string, file: File) => {
    setMessageAttachmentFile(sessionId, ref, file)
    setAttachmentFileRevision(revision => revision + 1)
  }, [sessionId])
  const showImageInputHint = !isExternalRuntime(sessionRuntime)
    && shouldShowImageInputHint(modelOptions, currentModelKey || defaultModelKey, attachmentSegments)
  const showAudioInputHint = !isExternalRuntime(sessionRuntime)
    && shouldShowAudioInputHint(modelOptions, currentModelKey || defaultModelKey, attachmentSegments)

  // Commands and recovery of messages from older pages still use the draft restoration path.
  const visibleSendFailure = sendState.failure

  // The mounted composer of a Session takes failed sends back and drops ones that arrived after
  // all ([D-webui-send-failure]); without one, the store edits the saved draft.
  const editWhenIdle = useCallback((targetSessionId: string, edit: DraftEdit, onDone: (draft: ComposerDraft) => void, fallback: () => void) => {
    const editor = editorRef.current
    if (!editor || activeSessionIdRef.current !== targetSessionId) { fallback(); return }
    editor.editWhenIdle(edit, draft => {
      if (draft === 'detached') { fallback(); return }
      if (!draft) return
      onDone(draft)
      commitDraft(draft, targetSessionId)
      if (activeSessionIdRef.current === targetSessionId) setDismissedSlashQuery(null)
    })
  }, [commitDraft])
  useEffect(() => registerLiveComposer(sessionId, {
    restore: (content, done) => editWhenIdle(sessionId, current => {
      const { draft, offset } = prependSubmittedDraft(content.draft, current)
      return { draft, caretShift: offset }
    }, () => { restoreSubmittedFiles(sessionId, content); done() }, () => { restoreToStoredDraft(sessionId, content); done() }),
    restoreIfEmpty: (content, take, done) => editWhenIdle(sessionId, current => isEmptyDraft(current) && take()
      ? { draft: content.draft, caretShift: serializeComposerDraft(content.draft).length } : null,
    () => { restoreSubmittedFiles(sessionId, content); done() }, () => restoreToEmptyStoredDraft(sessionId, content, take, done)),
    removeConfirmed: content => {
      let remainder: ComposerDraft | null = null
      editWhenIdle(sessionId, current => {
        remainder = removeSubmittedDraft(current, content.draft)
        return remainder && { draft: remainder, caretShift: serializeComposerDraft(remainder).length - serializeComposerDraft(current).length }
      }, draft => releaseConfirmedFiles(sessionId, content, draft), () => {
        const stored = removeSubmittedDraft(loadComposerDraft(sessionId), content.draft)
        if (!stored) return
        releaseConfirmedFiles(sessionId, content, stored)
        persistDraftSafely(sessionId, stored)
      })
    },
  }), [editWhenIdle, persistDraftSafely, sessionId])

  const handleSubmit = useCallback(async (e?: React.FormEvent, delivery: SendDelivery = 'now') => {
    if (e) e.preventDefault()
    if (unavailable || loading || recordingLockRef.current || submitInFlightRef.current || getSessionSendState(sessionId).sending) return
    // The message is what the editor shows now, letters still being composed included. Its text and
    // its files come from this one draft.
    const submittedDraft = editorRef.current?.flushForSubmit() || draftRef.current
    const submittedInput = serializeComposerDraft(submittedDraft)
    const refs = submittedDraft.segments.flatMap(segment => segment.type === 'attachment' ? [segment.ref] : [])
    if (!submittedInput.trim() && !refs.length && !notes.length) return
    const attachments = refs.flatMap(ref => {
      const file = getMessageAttachmentFile(sessionId, ref)
      return file ? [{ ref, file }] : []
    })
    if (attachments.length !== refs.length) {
      setDraftPersistenceError(t('composer.draft.reattach'))
      return
    }

    const targetSessionId = sessionId
    const command = isKnownCommand(submittedInput.trim())
    if (command && notifiedSessions(submittedDraft).length) {
      setDraftPersistenceError(t('composer.mention.notifyCommand'))
      return
    }
    if (command && queue.snapshot().rows.length) {
      setDismissedSlashQuery(submittedInput)
      return
    }
    // As stored now, whatever another tab did. Nothing waits for the documents to be read again.
    const noted = command ? [] : readNotes(sessionId).filter(noteText)
    if (!submittedInput.trim() && !attachments.length && !noted.length) return
    const content = { draft: noted.length ? makeComposerDraft([{ type: 'text', text: serializeNotes(noted, true) + (submittedInput.trim() || attachments.length ? '\n\n' : '') }, ...submittedDraft.segments]) : submittedDraft, files: attachments }
    const origin = (e?.nativeEvent as SubmitEvent | undefined)?.submitter || document.activeElement
    const focusRequest = origin && rootRef.current?.contains(origin) && editorRef.current?.keepsFocus() ? { origin, accepted: false } : null
    sendFocusRef.current = focusRequest
    const submission = command ? beginSubmission(targetSessionId, content) : null
    if (!command && !queue.append(content, delivery)) return
    if (noted.length) removeNotes(targetSessionId, new Set(noted.map(note => note.id)))
    const focused = sendFocusRef.current === focusRequest && !!focusRequest
    for (const { ref } of attachments) removeMessageAttachmentDraft(targetSessionId, ref)
    const empty = makePlainComposerDraft()
    if (activeSessionIdRef.current === targetSessionId) {
      editorRef.current?.replaceDraft(empty, focused)
      setDismissedSlashQuery(null)
    }
    commitDraft(empty, targetSessionId)
    if (!submission) {
      if (focusRequest) focusRequest.accepted = true
      return
    }
    submitInFlightRef.current = true
    let result: SendResult = { accepted: false }
    try {
      result = await onSend({ text: submittedInput.trim(), attachments, ...(delivery === 'now' ? {} : { delivery }) })
    } finally {
      submitInFlightRef.current = false
      if (!result.accepted && sendFocusRef.current === focusRequest) sendFocusRef.current = null
      finishSubmission(targetSessionId, submission, result)
    }
    if (result.accepted && focusRequest) focusRequest.accepted = true
  }, [commitDraft, loading, notes, onSend, queue, sessionId, unavailable])

  const [sendMenuAnchor, setSendMenuAnchor] = useState<HTMLElement | null>(null)
  const sendMenuEntries = useMemo((): ContextMenuEntry[] => {
    const choice = (delivery: SendDelivery, icon: ReactNode, label: string, description: string) => ({
      key: delivery,
      icon,
      label: <span className="flex min-w-0 flex-1 items-start justify-between gap-4">
        <span className="flex min-w-0 flex-col">
          <span>{label}</span>
          <span className="text-[11px] leading-4 text-fw-text-muted">{description}</span>
        </span>
        {!mobileUi && <kbd className="shrink-0 pt-px font-sans text-[11px] text-fw-text-muted">{deliveryShortcutLabel(delivery, sendKeyMode)}</kbd>}
      </span>,
      onSelect: () => { void handleSubmit(undefined, delivery) },
    })
    return [
      choice('now', <ArrowUp size={14} />, t('composer.delivery.now'), t('composer.delivery.nowDescription')),
      choice('when-idle', <Hourglass size={14} />, t('composer.delivery.whenIdle'), t('composer.delivery.whenIdleDescription')),
      choice('no-wake', <BellOff size={14} />, t('composer.delivery.noWake'), t('composer.delivery.noWakeDescription')),
    ]
  }, [handleSubmit, mobileUi, sendKeyMode])

  const handleCommandKeyDown = useCallback((e: KeyboardEvent): boolean => {
    if (isImeComposing(e)) {
      return false
    }

    if (mentionMenu.handleKeyDown(e)) return true

    if (showSlashCommandMenu) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        if (slashCommandSuggestions.length > 0) {
          highlightSuggestion((highlightedCommandIndex + 1) % slashCommandSuggestions.length, true)
        }
        return true
      }

      if (e.key === 'ArrowUp') {
        e.preventDefault()
        if (slashCommandSuggestions.length > 0) {
          highlightSuggestion(highlightedCommandIndex <= 0 ? slashCommandSuggestions.length - 1 : highlightedCommandIndex - 1, true)
        }
        return true
      }

      if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && enterRunsCommand) {
        e.preventDefault()
        void handleSubmit()
        return true
      }

      if ((e.key === 'Enter' || e.key === 'Tab') && !e.ctrlKey && !e.metaKey) {
        if (slashCommandSuggestions.length > 0) {
          e.preventDefault()
          applySlashCommand(slashCommandSuggestions[Math.max(highlightedCommandIndex, 0)])
          return true
        }
      }

      if (e.key === 'Escape') {
        e.preventDefault()
        setDismissedSlashQuery(input)
        return true
      }
    }

    if (e.key !== 'Enter') {
      return false
    }

    const delivery = sendDeliveryChoices ? deliveryForSendKey(e, sendKeyMode) : null
    if (delivery) {
      e.preventDefault()
      void handleSubmit(undefined, delivery)
      return true
    }

    if (isSendKey(e, sendKeyMode)) {
      e.preventDefault()
      void handleSubmit()
      return true
    }
    return false
  }, [applySlashCommand, enterRunsCommand, handleSubmit, highlightSuggestion, highlightedCommandIndex, input, mentionMenu, sendDeliveryChoices, sendKeyMode, showSlashCommandMenu, slashCommandSuggestions])
  commandKeyDownRef.current = handleCommandKeyDown
  const handleCommandKeyDownBridge = useCallback((event: KeyboardEvent) => commandKeyDownRef.current(event), [])

  // Files dropped anywhere on this Chat attach to its draft: on the composer at the drop point,
  // elsewhere at the caret. This one listener handles every drop on the Chat, so a drop adds
  // each file once.
  useEffect(() => {
    const chat = rootRef.current?.closest<HTMLElement>('.foxwarm-chat-root')
    if (!chat || unavailable || hidden) return
    let timer = 0
    // The Session panel shows other Sessions too, so it takes no files for this one. A key file
    // dropped on a question for a secret must not become an attachment; the page ignores it.
    const files = (event: DragEvent) => !!event.dataTransfer?.types.includes('Files')
      && !(event.target instanceof Element && event.target.closest('[data-session-panel-frame], [data-question-secret]'))
    const over = (event: DragEvent) => {
      if (!files(event) || recordingLockRef.current) return
      event.preventDefault()
      event.dataTransfer!.dropEffect = 'copy'
      setIsDragging(true)
      // Dragover repeats while the pointer stays over the Chat; its end clears the hint.
      window.clearTimeout(timer)
      timer = window.setTimeout(() => setIsDragging(false), 200)
    }
    const drop = (event: DragEvent) => {
      if (!files(event)) return
      event.preventDefault()
      window.clearTimeout(timer)
      setIsDragging(false)
      const dropped = Array.from(event.dataTransfer?.files || [])
      if (recordingLockRef.current || dropped.length === 0) return
      const onComposer = event.target instanceof Node && !!rootRef.current?.querySelector('.foxwarm-chat-composer-inner')?.contains(event.target)
      editorRef.current?.insertAttachments(dropped, onComposer ? { x: event.clientX, y: event.clientY } : undefined)
    }
    chat.addEventListener('dragover', over)
    chat.addEventListener('drop', drop)
    return () => {
      window.clearTimeout(timer)
      chat.removeEventListener('dragover', over)
      chat.removeEventListener('drop', drop)
    }
  }, [unavailable, hidden])

  const pushAsrDebug = useCallback((message: string) => {
    const timestamp = new Date().toLocaleTimeString([], { hour12: false })
    const line = `${timestamp} ${message}`
    console.info('[ASR debug]', line)
  }, [])

  const downsampleTo16k = useCallback((inputData: Float32Array, inputSampleRate: number) => {
    if (inputSampleRate === 16000) {
      return inputData
    }

    const ratio = inputSampleRate / 16000
    const outputLength = Math.max(1, Math.round(inputData.length / ratio))
    const output = new Float32Array(outputLength)
    let offsetResult = 0
    let offsetBuffer = 0

    while (offsetResult < output.length) {
      const nextOffsetBuffer = Math.min(inputData.length, Math.round((offsetResult + 1) * ratio))
      let accum = 0
      let count = 0
      for (let i = offsetBuffer; i < nextOffsetBuffer; i++) {
        accum += inputData[i]
        count++
      }
      output[offsetResult] = count > 0 ? accum / count : 0
      offsetResult++
      offsetBuffer = nextOffsetBuffer
    }

    return output
  }, [])

  const floatChunkToPcm16Buffer = useCallback((inputData: Float32Array, inputSampleRate: number) => {
    const downsampled = downsampleTo16k(inputData, inputSampleRate)
    const pcm16 = new Int16Array(downsampled.length)
    for (let i = 0; i < downsampled.length; i++) {
      const sample = Math.max(-1, Math.min(1, downsampled[i]))
      pcm16[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff
    }
    return pcm16.buffer
  }, [downsampleTo16k])

  const mergePcmChunksToBuffer = useCallback((chunks: Int16Array[]) => {
    const totalSamples = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
    const merged = new Int16Array(totalSamples)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.length
    }
    return merged.buffer
  }, [])

  const analyzeAudioChunk = useCallback((inputData: Float32Array) => {
    let peak = 0
    let sumSquares = 0

    for (let i = 0; i < inputData.length; i++) {
      const sample = inputData[i]
      const abs = Math.abs(sample)
      if (abs > peak) {
        peak = abs
      }
      sumSquares += sample * sample
    }

    const rms = inputData.length > 0 ? Math.sqrt(sumSquares / inputData.length) : 0
    return { rms, peak }
  }, [])

  const flushPendingStreamingChunks = useCallback((reason: string) => {
    const streamingSession = streamingSessionRef.current
    const chunks = pendingStreamingChunksRef.current
    if (!streamingSession || chunks.length === 0) {
      return
    }

    const totalBytes = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
    const chunkCount = chunks.length
    const payload = mergePcmChunksToBuffer(chunks)
    pendingStreamingChunksRef.current = []
    pushAsrDebug(`ws batch sent; reason=${reason} chunkCount=${chunkCount} bytes=${totalBytes}`)
    streamingSession.sendAudioChunk(payload)
  }, [mergePcmChunksToBuffer, pushAsrDebug])

  const handleRecordToggle = useCallback(async () => {
    if (recordingLockRef.current && recordingAbortRef.current && !streamingSessionRef.current) {
      recordingGenerationRef.current += 1
      recordingAbortRef.current.abort()
      recordingAbortRef.current = null
      await cleanupRecording()
      setIsRecordingAudio(false)
      setTranscribingAudio(false)
      unlockRecording()
      return
    }
    if (transcribingAudio || (recordingLockRef.current && !isRecordingAudio)) return

    if (isRecordingAudio) {
      setIsRecordingAudio(false)
      setTranscribingAudio(true)
      setTranscribeError(null)

      if (audioChunkCountRef.current > 0) {
        const avgRms = audioRmsSumRef.current / audioChunkCountRef.current
        pushAsrDebug(
          `rec stop requested; chunkCount=${audioChunkCountRef.current} avgRms=${avgRms.toFixed(4)} maxRms=${audioMaxRmsRef.current.toFixed(4)} maxPeak=${audioMaxPeakRef.current.toFixed(4)}`
        )
      } else {
        pushAsrDebug('rec stop requested; no audio chunks captured')
      }

      try {
        flushPendingStreamingChunks('stop')
        await cleanupRecording()
        if (activeSessionIdRef.current === sessionId) streamingSessionRef.current?.stop()
      } catch (e) {
        if (activeSessionIdRef.current !== sessionId) return
        console.error('Failed to stop streaming audio recording:', e)
        setTranscribeError(e instanceof Error ? e.message : t('composer.recording.stopFailed'))
        pushAsrDebug(`rec stop error; ${e instanceof Error ? e.message : 'Failed to stop streaming audio recording'}`)
        setTranscribingAudio(false)
        recordingGenerationRef.current += 1
        recordingAbortRef.current?.abort()
        recordingAbortRef.current = null
        streamingSessionRef.current?.cancel()
        streamingSessionRef.current = null
        unlockRecording()
      }
      return
    }

    if (loading || unavailable || !editorRef.current?.beginTranscription()) return
    const generation = ++recordingGenerationRef.current
    const controller = new AbortController()
    recordingAbortRef.current = controller
    const isCurrent = () => !controller.signal.aborted && recordingGenerationRef.current === generation && activeSessionIdRef.current === sessionId
    recordingLockRef.current = true
    setRecordingLocked(true)

    if (!navigator.mediaDevices?.getUserMedia) {
      setTranscribeError(t('composer.recording.unsupported'))
      controller.abort()
      recordingAbortRef.current = null
      unlockRecording()
      return
    }

    let pendingStream: MediaStream | null = null
    try {
      setTranscribeError(null)
      pushAsrDebug('rec start requested')
      setIsRecordingAudio(true)
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      pendingStream = stream
      if (!isCurrent()) { stream.getTracks().forEach(track => track.stop()); return }
      audioStreamRef.current = stream
      pushAsrDebug('mic stream granted')
      const streamingSession = await onCreateStreamingTranscriber({
        signal: controller.signal,
        draftText: serializeComposerDraft(draftRef.current),
        onPartial: (text) => {
          if (isCurrent()) editorRef.current?.updateTranscription(text)
        },
        onFinal: (text) => {
          if (!isCurrent()) return
          if (text.trim()) editorRef.current?.updateTranscription(text)
          else {
            pushAsrDebug('rec final text empty after trim')
          }
          recordingGenerationRef.current += 1
          controller.abort()
          recordingAbortRef.current = null
          unlockRecording(true)
          setTranscribingAudio(false)
          setIsRecordingAudio(false)
          streamingSessionRef.current = null
          void cleanupRecording()
        },
        onError: (message) => {
          if (!isCurrent()) return
          recordingGenerationRef.current += 1
          controller.abort()
          recordingAbortRef.current = null
          setTranscribeError(message)
          setTranscribingAudio(false)
          setIsRecordingAudio(false)
          unlockRecording()
          streamingSessionRef.current = null
          void cleanupRecording()
        },
        onDebug: pushAsrDebug,
      })
      if (!isCurrent()) { streamingSession.cancel(); stream.getTracks().forEach(track => track.stop()); return }

      const audioContext = new AudioContext()
      audioContextRef.current = audioContext
      await audioContext.resume().catch(() => {})
      if (!isCurrent()) {
        streamingSession.cancel()
        stream.getTracks().forEach(track => track.stop())
        void audioContext.close().catch(() => {})
        return
      }
      const source = audioContext.createMediaStreamSource(stream)
      const processor = audioContext.createScriptProcessor(4096, 1, 1)
      const gain = audioContext.createGain()
      gain.gain.value = 0

      audioSampleRateRef.current = audioContext.sampleRate
      recordingActiveRef.current = true
      audioChunkCountRef.current = 0
      audioMaxPeakRef.current = 0
      audioMaxRmsRef.current = 0
      audioRmsSumRef.current = 0
      pendingStreamingChunksRef.current = []
      streamingSessionRef.current = streamingSession
      streamingFlushTimerRef.current = setInterval(() => {
        flushPendingStreamingChunks('timer')
      }, 600)

      processor.onaudioprocess = (event) => {
        if (!recordingActiveRef.current) {
          return
        }
        const channelData = event.inputBuffer.getChannelData(0)
        const chunk = new Float32Array(channelData)
        const { rms, peak } = analyzeAudioChunk(chunk)
        const pcm16 = new Int16Array(floatChunkToPcm16Buffer(chunk, audioSampleRateRef.current))
        audioChunkCountRef.current += 1
        audioMaxPeakRef.current = Math.max(audioMaxPeakRef.current, peak)
        audioMaxRmsRef.current = Math.max(audioMaxRmsRef.current, rms)
        audioRmsSumRef.current += rms
        pendingStreamingChunksRef.current.push(pcm16)
        if (audioChunkCountRef.current <= 3 || audioChunkCountRef.current % 20 === 0) {
          pushAsrDebug(`mic chunk stats; count=${audioChunkCountRef.current} rms=${rms.toFixed(4)} peak=${peak.toFixed(4)}`)
        }
      }

      source.connect(processor)
      processor.connect(gain)
      gain.connect(audioContext.destination)

      audioSourceRef.current = source
      audioProcessorRef.current = processor
      audioGainRef.current = gain
      audioStreamRef.current = stream
      setIsRecordingAudio(true)
      pushAsrDebug(`rec started; audioContextSampleRate=${audioContext.sampleRate}; streaming batched by 600ms window`)
    } catch (e) {
      pendingStream?.getTracks().forEach(track => track.stop())
      if (!isCurrent()) return
      console.error('Failed to start microphone recording:', e)
      setTranscribeError(e instanceof Error ? e.message : t('composer.recording.startFailed'))
      pushAsrDebug(`rec start error; ${e instanceof Error ? e.message : 'Failed to start microphone recording'}`)
      recordingGenerationRef.current += 1
      recordingAbortRef.current?.abort()
      recordingAbortRef.current = null
      streamingSessionRef.current?.cancel()
      streamingSessionRef.current = null
      await cleanupRecording()
      setIsRecordingAudio(false)
      setTranscribingAudio(false)
      if (activeSessionIdRef.current === sessionId) unlockRecording()
    }
  }, [analyzeAudioChunk, cleanupRecording, floatChunkToPcm16Buffer, flushPendingStreamingChunks, isRecordingAudio, loading, onCreateStreamingTranscriber, pushAsrDebug, sessionId, transcribingAudio, unavailable, unlockRecording])

  return (
    <div
      ref={rootRef}
      className={`foxwarm-chat-composer foxwarm-content-gutter pointer-events-none absolute inset-x-0 bottom-0 z-20 pt-10 ${hidden ? '!hidden' : ''}`}
    >
      {isDragging && (
        <div data-composer-drop-hint className="absolute inset-0 flex items-center justify-center bg-fw-accent-surface/80 dark:bg-fw-accent-surface-strong/40 pointer-events-none">
          <div className="inline-flex items-center gap-2 rounded-lg border border-fw-accent-border dark:border-fw-accent-border bg-fw-surface/90 dark:bg-fw-canvas/80 px-4 py-3 text-fw-accent dark:text-fw-accent text-base font-semibold shadow-sm">
            <Paperclip size={18} />
            <span>{t('composer.dropFiles')}</span>
          </div>
        </div>
      )}

      <div
        className="foxwarm-chat-composer-inner foxwarm-chat-column pointer-events-auto"
      >
        {transcribeError && (
          <div role="alert" className="mb-3 rounded-lg border border-fw-warning-border bg-fw-warning-surface px-3 py-2 text-sm text-fw-warning dark:border-fw-warning-border/80 dark:bg-fw-warning-surface-strong/20 dark:text-fw-warning">
            {t('composer.recording.transcriptionFailed', { error: transcribeError })}
          </div>
        )}
        {sessionMissing && (
          <div className="mb-3 rounded-lg border border-fw-warning-border bg-fw-warning-surface px-3 py-2 text-sm text-fw-warning dark:border-fw-warning-border/80 dark:bg-fw-warning-surface-strong/20 dark:text-fw-warning">
            {t('composer.sessionMissing')}
          </div>
        )}
        {agentFrozen && !simple && (
          <FrozenAgentLine data-composer-frozen agent={agent!} label={agent!} canUnfreeze={!webUiIdentityMode && !isMember()}
            className="mb-3 rounded-lg border border-fw-info-border bg-fw-info-surface px-3 py-2" />
        )}

        {aboveInput}
        {!sessionMissing && <PendingMessages key={sessionId} queue={queue} view={pending} hasMessage={hasMessage} />}
        {visibleSendFailure && (
          <div role="alert" data-composer-send-failure={visibleSendFailure.kind} className="mb-3 rounded-lg border border-fw-danger-border bg-fw-danger-surface px-3 py-2 text-sm text-fw-danger dark:bg-fw-danger-surface-strong/20">
            {sendFailureText(visibleSendFailure)}
            {visibleSendFailure.kind !== 'network' && visibleSendFailure.detail && (
              <details className="mt-1 text-xs text-fw-text-muted">
                <summary className="w-fit cursor-pointer hover:text-fw-text-strong">{t('timeline.notice.details')}</summary>
                <p className="mt-1 whitespace-pre-wrap break-words">{visibleSendFailure.detail}</p>
              </details>
            )}
          </div>
        )}
        <div className="foxwarm-chat-composer-form-anchor relative">
          {showSlashCommandMenu && (
            <ComposerMenu data-slash-command-overlay="true" title={<span>{t('composer.commands.title')}</span>}
              keys={<span className="text-fw-caption" data-slash-command-keys={enterRunsCommand ? 'run' : 'apply'}>{t(enterRunsCommand ? 'composer.commands.keysRun' : 'composer.commands.keys')}</span>}>
            <div ref={slashMenuRef} className="min-h-0 flex-1 overflow-y-auto">
              {commandsLoading && (
                <div className="px-3 py-2 text-sm text-fw-text-muted">{t('composer.commands.loading')}</div>
              )}
              {!commandsLoading && commandsError && slashCommandSuggestions.length === 0 && slashCommandHints.length === 0 && (
                <div className="px-3 py-2 text-sm text-fw-danger dark:text-fw-danger">{commandsError}</div>
              )}
              {!commandsLoading && !commandsError && slashCommandSuggestions.length === 0 && slashCommandHints.length === 0 && (
                <div className="px-3 py-2 text-sm text-fw-text-muted">{t('composer.commands.noMatches')}</div>
              )}
              {slashCommandSuggestions.map((command, index) => {
                const isActive = index === highlightedCommandIndex
                return (
                  <button
                    key={command.key}
                    type="button"
                    data-active={isActive ? 'true' : 'false'}
                    onMouseDown={(e) => {
                      e.preventDefault()
                      applySlashCommand(command)
                    }}
                    onMouseEnter={() => highlightSuggestion(index, suggestionChosen)}
                    className={`w-full border-b border-fw-border-muted px-3 py-2 text-left transition last:border-b-0 dark:border-fw-border-muted ${isActive ? 'bg-fw-accent-surface dark:bg-fw-accent-surface-strong/30' : 'hover:bg-fw-hover dark:hover:bg-fw-hover/80'}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-sm text-fw-text-strong">{command.label}</span>
                      {command.requiresSession === false && (
                        <span className="rounded bg-fw-neutral-surface px-1.5 py-0.5 text-[10px] text-fw-text-muted dark:bg-fw-surface dark:text-fw-text-muted">{t('composer.commands.global')}</span>
                      )}
                    </div>
                    <div className="mt-0.5 text-xs text-fw-text">{command.description}</div>
                    {command.usage && (
                      <div className="mt-1 font-mono text-[11px] text-fw-text-muted">{command.usage}</div>
                    )}
                  </button>
                )
              })}
              {slashCommandHints.map((hint, index) => (
                <div
                  key={hint.key}
                  className={`px-3 py-2 text-left ${slashCommandSuggestions.length > 0 || index > 0 ? 'border-t border-fw-border-muted dark:border-fw-border-muted' : ''}`}
                >
                  <div className="font-mono text-sm text-fw-text-strong">{hint.label}</div>
                  {hint.description && (
                    <div className="mt-0.5 text-xs text-fw-text">{hint.description}</div>
                  )}
                  {hint.usage && (
                    <div className="mt-1 font-mono text-[11px] text-fw-text-muted">{hint.usage}</div>
                  )}
                </div>
              ))}
            </div>
            </ComposerMenu>
          )}
          {mentionMenu.open && <ComposerMentionMenu menu={mentionMenu} />}

          <form
            onSubmit={handleSubmit}
            aria-busy={loading || undefined}
            className={`foxwarm-chat-composer-form rounded-[30px] border border-fw-border/90 bg-fw-surface-sunken/75 shadow-[var(--foxwarm-panel-shadow)] backdrop-blur-[5px] transition focus-within:border-fw-border-strong focus-within:bg-fw-surface/92 dark:border-fw-border/90 dark:bg-fw-surface/70 dark:focus-within:border-fw-border-strong dark:focus-within:bg-fw-surface/92 ${
              isDragging ? 'border-fw-accent-border dark:border-fw-accent-border' : ''
            }`}
          >
        <input
          ref={fileInputRef}
          data-composer-file-input
          type="file"
          tabIndex={-1}
          aria-hidden="true"
          multiple
          onChange={(e) => {
            if (!recordingLockRef.current && e.target.files) {
              editorRef.current?.insertAttachments(Array.from(e.target.files))
            }
            e.currentTarget.value = ''
          }}
          className="hidden"
        />
        <ComposerAttachmentGrid key={sessionId}
          attachments={attachmentSegments}
          resolveFile={ref => getMessageAttachmentFile(sessionId, ref)}
          disabled={unavailable || recordingLocked}
          onOpen={ref => editorRef.current?.openAttachment(ref)}
          onRemove={ref => editorRef.current?.removeAttachment(ref)}
        />
        <ComposerNotes session={sessionId} notes={notes} />
        <InlineComposerEditor
          ref={editorRef}
          draftId={sessionId}
          sessionId={sessionId}
          value={draft}
          disabled={unavailable || recordingLocked}
          placeholder={sessionMissing
            ? t('composer.placeholder.missing')
            // Simple mode's paused notice already says why, without naming Agents.
            : agentFrozen ? simple ? '' : t('composer.placeholder.frozen')
            : answersQuestion ? t('composer.placeholder.answer')
            : mobileUi ? '' : t(webUiIdentityMode || isMember() || simple ? 'composer.placeholder.identity' : 'composer.placeholder.sessionMessage', { key: sendShortcutLabel(sendKeyMode) })}
          onChange={(nextDraft) => {
            commitDraft(nextDraft)
            setDismissedSlashQuery(null)
          }}
          onBlur={() => persistDraftSafely(sessionId, draftRef.current)}
          onAttachFiles={(files) => createMessageAttachmentDrafts(sessionId, files, draftRef.current.segments.flatMap(segment => segment.type === 'attachment' ? [segment.ref] : [])).map(({ ref, file }) => ({
            type: 'attachment',
            ref,
            name: file.name || 'attachment',
            mimeType: file.type || 'application/octet-stream',
            size: file.size,
          }))}
          resolveAttachmentFile={(ref) => getMessageAttachmentFile(sessionId, ref)}
          onReattachFile={reattachFile}
          onOpenQuote={onOpenQuote}
          onCompositionPresenceChange={setPendingCompositionText}
          onMentionChange={setMention}
          onCommandKeyDown={handleCommandKeyDownBridge}
        />
        {draftPersistenceError && <div className="px-3 pb-1 text-xs text-fw-danger" role="alert">{draftPersistenceError}</div>}
        {!!pending.rows.length && isKnownCommand(input.trim()) && <div className="px-3 pb-1 text-fw-small text-fw-warning" role="alert">{t('composer.pending.command')}</div>}
        {showImageInputHint && <div className="px-3 pb-1 text-xs text-fw-warning" role="status" data-image-input-hint="true">{t('composer.imageUnsupported')}</div>}
        {showAudioInputHint && <div className="px-3 pb-1 text-xs text-fw-warning" role="status" data-audio-input-hint="true">{t('composer.audioUnsupported')}</div>}
        <div data-composer-toolbar className="flex items-center justify-between gap-2 px-2 pb-1">
          <div className="flex min-w-0 flex-1 items-center gap-1">
            <div className="flex min-w-0 shrink-0 items-center gap-1 pb-0.5">
              <button
                type="button"
                onClick={() => { if (!recordingLockRef.current) fileInputRef.current?.click() }}
                disabled={recordingLocked}
                className="foxwarm-touch-target foxwarm-touch-target-32 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-fw-text-muted transition hover:bg-fw-hover hover:text-fw-text disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent dark:hover:bg-fw-hover dark:hover:text-fw-text-inverse"
                data-tooltip
                aria-label={t('composer.attachFiles')}
              >
                <Plus size={18} aria-hidden="true" />
              </button>
              <ComposerVoiceButton
                inCall={!!live?.active}
                dictation={asrAvailable ? { recording: isRecordingAudio, finalizing: transcribingAudio, toggle: () => void handleRecordToggle() } : undefined}
                call={live?.status?.enabled && !webUiIdentityMode && !isExternalRuntime(sessionRuntime)
                  ? { blocked: live.recording || recordingLocked, dial: () => live.request(sessionId) } : undefined}
                // On a phone a long press or the Session menu switches; simple mode has no such menu.
                arrow={!mobileUi || simple}
                disabled={unavailable}
              />
            </div>
            {!webUiIdentityMode && !simple && isExternalRuntime(sessionRuntime) && <AcpModelPicker
              // Not the bare ID: NodePicker beside it has that key, and a duplicate leaves this one behind when the runtime changes.
              key={`acp:${sessionId}`}
              name={externalRuntimeLabel || 'ACP'}
              runtime={externalRuntime}
              disabled={unavailable}
              onChange={onChangeAcpSelection}
            />}
            {!webUiIdentityMode && !simple && !isExternalRuntime(sessionRuntime) && <ModelSelector
              compact={compactModelSelector}
              options={modelOptions}
              defaults={modelDefaults}
              currentModelKey={currentModelKey}
              sessionModel={sessionModel}
              defaultModelKey={defaultModelKey}
              childModelDefault={childModelDefault}
              childModelPolicySource={childModelPolicySource}
              childPolicyChain={childPolicyChain}
              effectiveChildModelKey={effectiveChildModelKey}
              effort={effort}
              effectiveEffort={effectiveEffort}
              effortAllowed={effortAllowed}
              effortDefault={effortDefault}
              childEffortDefault={childEffortDefault}
              effectiveChildEffort={effectiveChildEffort}
              childEffortAllowed={childEffortAllowed}
              childModelEffortDefault={childModelEffortDefault}
              busy={modelBusy}
              refreshing={modelsRefreshing}
              error={modelError}
              onChangeModel={onChangeModel}
              onChangeChildModel={onChangeChildModel}
              onChangeEffort={onChangeEffort}
              onChangeChildEffort={onChangeChildEffort}
              onRefreshModels={onRefreshModels}
              onOpenModelSettings={onOpenModelSettings}
            />}
            {!webUiIdentityMode && !simple && onChangeNode && <NodePicker
              key={sessionId}
              sessionId={sessionId}
              currentNode={currentNode}
              disabled={sessionMissing}
              compact={compactNodePicker}
              phone={mobileUi}
              openRef={openNodePickerRef}
              onChangeNode={onChangeNode}
            />}
          </div>
          {showSideStop && <button
            type="button"
            data-composer-side-stop
            onClick={() => { if (!recordingLockRef.current && !sessionMissing) onStop?.() }}
            disabled={sessionMissing || recordingLocked || stopPending}
            className="foxwarm-touch-target foxwarm-touch-target-32 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-fw-border-strong bg-fw-surface text-fw-text transition-colors duration-fw hover:bg-fw-hover hover:text-fw-text-strong disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-fw-surface"
            aria-label={t('composer.stop')}
            data-tooltip={t('composer.stopShort')}
          >
            <Square size={11} fill="currentColor" />
          </button>}
          {sendDeliveryChoices && !showStop && <button
            type="button"
            disabled={unavailable || recordingLocked || loading || (!input.trim() && attachmentSegments.length === 0 && !notes.length && !pendingCompositionText)}
            onClick={(event) => setSendMenuAnchor(sendMenuAnchor ? null : event.currentTarget)}
            className="foxwarm-composer-send-options foxwarm-touch-target foxwarm-touch-target-28 -mr-1 inline-flex h-8 w-7 shrink-0 items-center justify-center rounded-full text-fw-text-muted transition hover:bg-fw-hover hover:text-fw-text-strong disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
            aria-haspopup="menu"
            aria-expanded={!!sendMenuAnchor}
            aria-label={t('composer.delivery.options')}
            data-tooltip
          >
            <ChevronUp size={16} />
          </button>}
          <ContextMenu
            open={!!sendMenuAnchor}
            anchor={sendMenuAnchor}
            preferredPlacement="bottom-end"
            onClose={() => setSendMenuAnchor(null)}
            entries={sendMenuEntries}
          />
          <button
            type={showStop ? 'button' : 'submit'}
            onClick={showStop ? () => {
              // A just-committed IME/paste transaction must never turn a send into cancellation.
              const current = editorRef.current?.flushForSubmit() || draftRef.current
              if (serializeComposerDraft(current).trim() || notes.length || current.segments.some(segment => segment.type === 'attachment')) { void handleSubmit(); return }
              if (!recordingLockRef.current && !sessionMissing) onStop?.()
            } : undefined}
            disabled={sessionMissing || recordingLocked || (showStop && stopPending) || (!showStop && (unavailable || loading || (!input.trim() && attachmentSegments.length === 0 && !notes.length && !pendingCompositionText)))}
            className="foxwarm-composer-send-button foxwarm-touch-target foxwarm-touch-target-40 inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-fw-text-strong text-fw-surface transition hover:bg-fw-text disabled:bg-fw-border-strong disabled:text-fw-text-muted disabled:cursor-not-allowed"
            onContextMenu={sendDeliveryChoices && !showStop ? (event) => {
              event.preventDefault()
              setSendMenuAnchor(event.currentTarget)
            } : undefined}
            data-composer-action={showStop ? 'stop' : 'send'}
            aria-label={showStop ? t('composer.stop') : pending.rows.some(row => row.state !== 'posting') ? t('composer.pending.add') : t('composer.send')}
            {...tooltip({ keys: showStop ? undefined : sendShortcutLabel(sendKeyMode) })}
          >
            {showStop ? <Square size={14} fill="currentColor" /> : <ArrowUp size={18} />}
          </button>
        </div>
          </form>
        </div>
      </div>
    </div>
  )
})

export default ChatComposer
