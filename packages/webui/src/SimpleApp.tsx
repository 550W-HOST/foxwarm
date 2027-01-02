import { isPrimaryPointerCoarse } from './pointerQueries'
import { DocNotesContext } from './docNotesContext'
import { isMember, canWork, workAgents } from './memberAccess'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, ChevronRight, LayoutPanelLeft, Menu, NotebookText, SquarePen, X } from 'lucide-react'
import { BriefReader } from './components/SessionBrief'
import { codeFileHref, type OpenCodeFileHandler } from './components/CodeFileLink'
import { hasBrief, useBriefUnread } from './sessionBrief'
import { loadMasterNodeOffered } from './masterNode'
import GlobalSearchPalette from './components/GlobalSearchPalette'
import { beginJump, noteRevealPlace, requestMessageReveal, type MessageHit } from './globalSearch'
import { beginComposerFocus } from './composerFocus'
import { modalUiActive, shortcutPlatform, workbenchShortcut } from './workbenchShortcuts'
import Chat from './components/Chat'
import SimpleSidebar, { SimpleDrawer } from './components/SimpleSidebar'
import SimpleAccountCard from './components/SimpleAccountCard'
import { PageCatalog, useSimplePageCatalog } from './management/pageSearch'
import type { ManagementSection } from './management/sections'
import type { ManagementFocusTarget } from './pageCatalog'
import type { ManagementNavigationRequest } from './management/NavigationRequests'
import { useLiveSystemRows } from './components/SystemShared'
import { loadReminders } from './simpleReminders'
import { useBackgroundWork, WORK_CHANGED_EVENT } from './simpleBackground'
import type { TimerRow } from './systemTimers'
import SimpleTopicPanel from './components/SimpleTopicPanel'
import { LiveCallPanel } from './components/LiveCalls'
import ChildConversationPanel from './components/ChildConversationPanel'
import { progressCardName } from './components/ProgressCards'
import { WebUiImageSessionContext } from './components/ImageParts'
import { useChatPreferences, useMobileChatViewport } from './chatPreferences'
import { useTheme } from './theme/useTheme'
import { useI18n } from './i18n/react'
import { API_BASE_PATH } from './config'
import { applyCustomTabIcon, normalizeWebUiBranding, webUiTitle, type WebUiBranding } from './webUiBranding'
import { saveWebUiMode } from './webUiMode'
import { confirmDiscardModels } from './management/modelsDraft'
import NoticeToast, { noticeActionClass } from './components/NoticeToast'
import { connectionFlowTopic, setConnectionFlowTopic } from './connectionReturn'
import { chooseTopic, createTopic, fetchTopics, reusableTopic, loadCardMemory, loadStoredTopic, progressState, storeCardMemory, storeTopic, type CardMemory, type SubtreeSession } from './simpleTopic'
import { useSessionSubtree } from './useSessionSubtree'
import { hasComposerDraft } from './composerDraft'
import { useTopicActivity, type TopicNotice } from './topicActivity'
import { PlainPresentationContext } from './plainPresentation'
import { useSessionIdleNotifications, type SessionIdleNotificationSession } from './sessionIdleNotifications'
import { openPageWindow } from './iosApp'
import { usePushNavigation } from './pushNavigation'
import { useNewResults } from './sessionSeen'
import { tooltip } from './tooltip'
import { AGENTS_CHANGED_EVENT, describeError, notifyAgentsChanged, publishFrozenAgents, transfersApi } from './agentTransfers'

const StandaloneManagement = lazy(() => import('./management/StandaloneManagement'))

const openBriefFile: OpenCodeFileHandler = (_label, lines, target) => {
  if (target) openPageWindow(codeFileHref({ kind: 'openFile', nodeId: target.nodeId, path: target.resolvedPath, ...lines }))
}

/** The Agent whose top-level Sessions are the topics. */
const TOPIC_AGENT = 'main'
const SIDEBAR_COLLAPSED_KEY = 'foxwarm_simple_sidebar_collapsed_v1'
/** Marks the history entry that an open phone overlay (drawer, background-work view, Settings) holds. */
const OVERLAY_STATE = 'simpleOverlay'
// In `history.state`: the `TopicVisit`s open at this entry, oldest first. They live there, not in
// the page, because iOS drops a page in the background and reloads it at the same entry.
const VISIT_STATE = 'simpleVisits'
/** The IDs of visits that are over, which entries below this one may still name. */
const ENDED_STATE = 'simpleVisitsEnded'

/** A topic a notification opened over another one, which Back returns to. */
interface TopicVisit {
  id: string
  to: string
  from: { topicId: string; name: string; detail: { id: string; displayName: string | null } | 'brief' | null }
}
const readVisits = (): TopicVisit[] => window.history.state?.[VISIT_STATE] ?? []
const readEnded = () => new Set<string>(window.history.state?.[ENDED_STATE])
function endVisits(ended: Set<string>) {
  const { [VISIT_STATE]: _, ...state } = window.history.state ?? {}
  window.history.replaceState({ ...state, [ENDED_STATE]: [...ended] }, '')
}

/**
 * Whether the topics' Agent is frozen for a transfer (an export from Setup). Read again after
 * transfer actions, and every 30 seconds while frozen, since a Backup export unfreezes by itself.
 */
function useTopicsPaused() {
  const [paused, setPaused] = useState(false)
  const load = useCallback(async () => {
    if (isMember()) return
    try {
      const response = await fetch(`${API_BASE_PATH}/agents`, { cache: 'no-store' })
      if (!response.ok) return
      const payload = await response.json().catch(() => ({}))
      const agents: Array<{ id?: unknown; frozenForTransfer?: unknown }> = Array.isArray(payload.agents) ? payload.agents : []
      publishFrozenAgents(agents)
      setPaused(agents.some(agent => agent.id === TOPIC_AGENT && agent.frozenForTransfer === true))
    } catch { /* Keep the last state. */ }
  }, [])
  useEffect(() => {
    void load()
    const onChanged = () => { void load() }
    window.addEventListener(AGENTS_CHANGED_EVENT, onChanged)
    return () => window.removeEventListener(AGENTS_CHANGED_EVENT, onChanged)
  }, [load])
  useEffect(() => {
    if (!paused) return
    const timer = window.setInterval(() => { void load() }, 30_000)
    return () => window.clearInterval(timer)
  }, [load, paused])
  return paused
}

function PausedNotice() {
  const { t } = useI18n()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const resume = async () => {
    if (!window.confirm(t('simple.paused.resumeConfirm'))) return
    setBusy(true)
    setError(null)
    try { await transfersApi.unfreeze(TOPIC_AGENT); notifyAgentsChanged() }
    catch (failure) { setError(describeError(failure).message) }
    finally { setBusy(false) }
  }
  return (
    <div role="status" data-simple-paused className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-fw-info-border bg-fw-info-surface px-4 py-2 text-sm text-fw-info">
      <span className="min-w-0 flex-1 basis-60">{t('simple.paused.notice')}</span>
      <button type="button" data-simple-resume disabled={busy} onClick={() => void resume()} className="shrink-0 rounded-full border border-fw-info-border bg-fw-surface px-3 py-1 text-sm font-medium text-fw-text-strong hover:bg-fw-hover disabled:opacity-50">{t('simple.paused.resume')}</button>
      {error && <span role="alert" className="basis-full text-fw-danger">{error}</span>}
    </div>
  )
}

/** Another topic finished or waits for the user: a short notice that opens it, and goes by itself. */
function TopicNoticeToast({ notice, onOpen, onDismiss }: { notice: TopicNotice; onOpen: (topicId: string) => void; onDismiss: () => void }) {
  const { t } = useI18n()
  useEffect(() => {
    const timer = window.setTimeout(onDismiss, 10_000)
    return () => window.clearTimeout(timer)
  }, [notice, onDismiss])
  const name = notice.name?.trim() || t('simple.header.untitled')
  return (
    <NoticeToast data-simple-topic-notice={notice.kind} onClose={onDismiss}>
      <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${notice.kind === 'waiting' ? 'bg-fw-warning' : 'bg-fw-accent'}`} />
      <span className="min-w-0 truncate">{t(notice.kind === 'waiting' ? 'simple.notice.waiting' : 'simple.notice.done', { name })}</span>
      <button type="button" data-simple-topic-notice-open onClick={() => { onDismiss(); onOpen(notice.topicId) }} className={noticeActionClass}>{t('simple.notice.open')}</button>
    </NoticeToast>
  )
}

/** Settings' way to everything else: full mode on the Management Center, after the Models draft check. */
function MoreSettings({ onOpen }: { onOpen: () => Promise<void> }) {
  const { t } = useI18n()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  return <>
    <button type="button" data-simple-settings-more disabled={busy} onClick={async () => {
      if (!confirmDiscardModels()) return
      setBusy(true)
      setFailed(false)
      try { await onOpen() } catch { setFailed(true); setBusy(false) }
    }} className="flex min-h-9 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-fw-text hover:bg-fw-hover disabled:opacity-50">
      <LayoutPanelLeft className="h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />
      <span className="min-w-0 flex-1">{t('simple.settings.more')}</span>
      <ChevronRight className="h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />
    </button>
    {failed && <p role="alert" className="px-2 pb-1 text-xs text-fw-danger">{t('simple.menu.switchFailed')}</p>}
  </>
}

const STATE_KEYS = {
  running: 'simple.background.state.running',
  waiting: 'simple.background.state.waiting',
  done: 'simple.background.state.done',
  failed: 'simple.background.state.failed',
  stopped: 'simple.background.state.stopped',
} as const

/**
 * Simple mode: one page with the current topic's conversation. A topic is a top-level Session
 * of the default Agent; its background work shows as progress cards above the input, and the
 * questions and approvals of the whole topic share one dock. Everything else stays in full mode.
 */
export default function SimpleApp() {
  useTheme()
  const { t } = useI18n()
  const preferences = useChatPreferences()
  const isMobile = useMobileChatViewport()
  const [topicId, setTopicId] = useState<string | null>(null)
  const [topicName, setTopicName] = useState<string | null>(null)
  const [startError, setStartError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [detail, setDetail] = useState<SubtreeSession | 'brief' | null>(null)
  const openChild = detail === 'brief' ? null : detail
  useEffect(() => { noteRevealPlace([topicId, openChild?.id]) }, [topicId, openChild?.id])
  const [fileLinksReady, setFileLinksReady] = useState(false)
  useEffect(() => {
    if (detail === 'brief' && !isMember() && !fileLinksReady) {
      void loadMasterNodeOffered().then(offered => setFileLinksReady(offered !== null))
    }
  }, [detail, fileLinksReady])
  const [setupNonce, setSetupNonce] = useState(0)
  const [setupSection, setSetupSection] = useState<{ section: ManagementSection; focus?: ManagementFocusTarget }>({ section: 'models' })
  const [setupRequest, setSetupRequest] = useState<ManagementNavigationRequest | null>(null)
  const setupOpen = useRef(false)
  setupOpen.current = setupNonce > 0
  // Opens Settings at the section (and at a setting there for a search result). Open Settings
  // switches section in place, as its navigation does, so a Models draft and its guard stay.
  const openSettings = useCallback((section: ManagementSection, focus?: ManagementFocusTarget) => {
    if (setupOpen.current) { setSetupRequest(current => ({ section, focus, nonce: (current?.nonce || 0) + 1 })); return }
    setSetupSection({ section, focus })
    setSetupNonce(value => value + 1)
  }, [])
  // Leaves an open Settings for a conversation, unless the user keeps an unsaved Models draft there.
  const leaveSettings = () => {
    if (setupOpen.current && !confirmDiscardModels()) return false
    setSetupNonce(0)
    return true
  }
  const pageCatalog = useSimplePageCatalog(openSettings)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try { const stored = localStorage.getItem(SIDEBAR_COLLAPSED_KEY); return stored === null ? window.innerWidth < 1024 : stored === 'true' } catch { return false }
  })
  const toggleSidebar = useCallback(() => setSidebarCollapsed(value => {
    try { localStorage.setItem(SIDEBAR_COLLAPSED_KEY, String(!value)) } catch { /* storage unavailable */ }
    return !value
  }), [])
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [branding, setBranding] = useState<WebUiBranding>({ instanceName: '', tabIcon: '' })
  // Setup edits the browser name and icon only once the saved values are known.
  const [brandingLoaded, setBrandingLoaded] = useState(false)
  const { subtree, reload } = useSessionSubtree(topicId)
  const brief = subtree?.root?.brief
  const briefUnread = useBriefUnread(topicId, brief)
  const { topics, loaded: topicsLoaded, topicMarks, attention, notice, dismissNotice, reload: reloadTopics } = useTopicActivity(topicId)
  const background = useBackgroundWork(topics, topicId, subtree)
  // After a Stop, the open topic and the topics' activity are read again at once.
  useEffect(() => {
    const changed = () => { reload(); reloadTopics() }
    window.addEventListener(WORK_CHANGED_EVENT, changed)
    return () => window.removeEventListener(WORK_CHANGED_EVENT, changed)
  }, [reload, reloadTopics])
  const reminders = useLiveSystemRows<TimerRow>(loadReminders, 'timers-changed', !isMember())
  const paused = useTopicsPaused()
  const [cardMemory, setCardMemory] = useState<CardMemory>({ since: 0, opened: {} })
  useEffect(() => { if (topicId) setCardMemory(loadCardMemory(topicId)) }, [topicId])
  const updateCardMemory = useCallback((change: (memory: CardMemory) => CardMemory) => {
    if (!topicId) return
    setCardMemory(current => {
      const next = change(current)
      if (next !== current) storeCardMemory(topicId, next)
      return next
    })
  }, [topicId])
  const noteUserInput = useCallback((at: number) => updateCardMemory(memory => at > memory.since ? { ...memory, since: at } : memory), [updateCardMemory])
  const openCard = useCallback((session: SubtreeSession) => {
    setDetail(session)
    const state = progressState(session)
    if (state === 'failed' || state === 'stopped') updateCardMemory(memory => ({ ...memory, opened: { ...memory.opened, [session.id]: session.lastMessageTime ?? 0 } }))
  }, [updateCardMemory])

  const shownTopic = useRef<string | null>(null)
  const showTopic = useCallback((sessionId: string) => {
    shownTopic.current = sessionId
    setTopicId(sessionId)
    setDetail(null)
    storeTopic(sessionId)
  }, [])
  // Topics opened by notifications, over one another.
  const [openedVisits] = useState(readVisits)
  const visits = useRef(openedVisits)
  const [openedEnded] = useState(readEnded)
  const endedVisits = useRef(openedEnded)
  const [visiting, setVisiting] = useState(openedVisits.length > 0)
  // A topic the user chooses is a place of its own: there is nothing to return to from it.
  const openTopic = useCallback((sessionId: string) => {
    if (visits.current.length) {
      for (const visit of visits.current) endedVisits.current.add(visit.id)
      visits.current = []
      endVisits(endedVisits.current)
    }
    setVisiting(false)
    showTopic(sessionId)
  }, [showTopic])

  // Not under an open Settings, where a conversation can start by itself.
  // A phone's message box opens, with its keyboard, when the user touches it.
  const focusComposer = () => window.setTimeout(() => !setupOpen.current && !isPrimaryPointerCoarse() && document.querySelector<HTMLElement>('[data-simple-app] .foxwarm-chat-root .cm-content')?.focus(), 0)

  const canCreate = !isMember() || workAgents().length > 0
  const newTopic = useCallback(async () => {
    if (!canCreate) { setStartError(t('members.noSessions')); return }
    setCreating(true)
    setStartError(null)
    try {
      // A topic nobody has written in yet is reused, so the pen doesn't pile up empty "New
      // conversation" entries; the composer takes focus either way. A draft belongs to its own
      // Session, so another empty one holding a draft (typed in full mode, say) is not reused.
      const empty = reusableTopic((await fetchTopics(20, undefined, { empty: 'only' }).catch(() => []))
        .filter(row => (!isMember() || row.agent === workAgents()[0]) && (row.id === topicId || !hasComposerDraft(row.id))))
      openTopic(empty ?? await createTopic())
      setTopicName(null)
      focusComposer()
    }
    catch { setStartError(t('simple.newTopicFailed')) }
    finally { setCreating(false) }
  }, [openTopic, t, topicId])

  // A topic that couldn't start while conversations were paused starts once they resume, but only
  // after the first topic request found none and its own start isn't in flight: a quick Resume
  // while that request still loads leaves the start to it, so only one topic is made.
  const wasPaused = useRef(paused)
  const noTopicFound = useRef(false)
  const startOnResume = useRef(false)
  useEffect(() => {
    if (wasPaused.current && !paused) startOnResume.current = true
    wasPaused.current = paused
    if (topicId) { startOnResume.current = false; return }
    if (paused || creating || !noTopicFound.current || !startOnResume.current) return
    startOnResume.current = false
    void newTopic()
  }, [paused, topicId, creating, newTopic])

  useEffect(() => { if (topicId) setConnectionFlowTopic(topicId) }, [topicId])
  useEffect(() => () => setConnectionFlowTopic(undefined), [])

  // Open the remembered topic, otherwise the newest; an installation without one starts one.
  useEffect(() => {
    let active = true
    // A reload stays on the topic a notification opened, with its way back. Back from an
    // authorization, the topic it started in comes before the one another tab opened since.
    const visited = visits.current.at(-1)?.to
    const remembered = visited ?? connectionFlowTopic() ?? loadStoredTopic()
    fetchTopics(20, undefined, { empty: 'hide', current: remembered }).then(topics => {
      // Back can be quicker than this.
      if (!active || shownTopic.current) return
      const chosen = chooseTopic(topics, remembered)
      if (chosen) { (chosen === visited ? showTopic : openTopic)(chosen); setTopicName(topics.find(topic => topic.id === chosen)?.displayName || null) }
      else { noTopicFound.current = true; void newTopic() }
    }).catch(() => { if (active) setStartError(t('simple.menu.topicsFailed')) })
    return () => { active = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (isMember()) return
    let active = true
    fetch(`${API_BASE_PATH}/webui/settings`).then(response => response.ok ? response.json() : null)
      .then(data => { if (active && data) { setBranding(normalizeWebUiBranding(data.settings)); setBrandingLoaded(true) } }).catch(() => {})
    return () => { active = false }
  }, [])

  // Idle and question notifications follow the topic only; background work reports through it.
  const notified = useMemo(() => subtree?.root ? [subtree.root as SessionIdleNotificationSession] : [], [subtree?.root])
  const visibleTopic = topicId && !setupNonce && !(isMobile && (drawerOpen || detail)) ? [topicId] : []
  const { closeNotification } = useSessionIdleNotifications(notified, { visibleSessionIds: visibleTopic, onOpenSession: openTopic })
  useNewResults(notified, { visibleSessionIds: visibleTopic, onSeen: closeNotification })
  const pushNotice = usePushNavigation(({ topic, session, request }, launched) => {
    if (!leaveSettings()) return
    setDrawerOpen(false)
    closeSearch(false)
    setStartError(null)
    if (isMobile && !launched && topicId && topic !== topicId) {
      const from = { topicId, name: rootName, detail: detail && detail !== 'brief' ? { id: detail.id, displayName: detail.displayName ?? null } : detail }
      visits.current = [...visits.current, { id: String(Date.now() + Math.random()), to: topic, from }]
      setVisiting(true)
      // An overlay that was open has an entry already, and closes now.
      const { [OVERLAY_STATE]: overlay, ...state } = window.history.state ?? {}
      window.history[overlay ? 'replaceState' : 'pushState']({ ...state, [VISIT_STATE]: visits.current }, '')
      showTopic(topic)
      // The view opened with it, if any, needs an entry above the new one.
      setHistoryTick(value => value + 1)
    } else if (topic !== topicId) openTopic(topic)
    else setDetail(null)
    setTopicName(null)
    if (session !== topic && !request) setDetail({ id: session, displayName: null })
  }, !!topicId || !!startError)

  const rootName = subtree?.root?.displayName?.trim() || topicName?.trim() || ''
  const title = rootName || t('simple.header.untitled')
  // Topics that finished or wait for the user count in the tab title, as in a mail client.
  useEffect(() => {
    const base = webUiTitle(branding.instanceName, topicId && rootName ? rootName : undefined)
    document.title = attention > 0 ? `(${attention}) ${base}` : base
  }, [branding.instanceName, attention, topicId, rootName])
  useEffect(() => { applyCustomTabIcon(branding.tabIcon) }, [branding.tabIcon])

  // A card's view follows the card: it closes when that work leaves the topic.
  // The open view follows its work's latest state, also beyond the subtree's first page.
  const child = openChild ? subtree?.sessions.find(session => session.id === openChild.id) ?? background.find(item => item.session.id === openChild.id)?.session ?? openChild : null
  const closeDetail = useCallback(() => setDetail(null), [])

  const switchToFull = useCallback(async () => {
    // Full mode opens on this conversation.
    const previous = window.location.hash
    if (topicId) window.history.replaceState(null, '', `#session/${encodeURIComponent(topicId)}`)
    try { await saveWebUiMode('full') }
    catch (error) { window.history.replaceState(null, '', previous || window.location.pathname + window.location.search); throw error }
  }, [topicId])
  // Settings' More settings: full mode, on the Management Center.
  const openFullSettings = useCallback(async () => {
    const previous = window.location.hash
    window.history.replaceState(null, '', '#system')
    try { await saveWebUiMode('full') }
    catch (error) { window.history.replaceState(null, '', previous || window.location.pathname + window.location.search); throw error }
  }, [])


  // Search (D-webui-global-search): topics by name and the conversations of every topic,
  // from the header button or Ctrl/Cmd+K; Esc returns focus where it was.
  const [searchOpen, setSearchOpen] = useState(false)
  // A hit whose message the conversation no longer holds (cleared history): its topic opens
  // with a short notice that goes by itself.
  const [messageGone, setMessageGone] = useState(0)
  useEffect(() => {
    if (!messageGone) return
    const timer = window.setTimeout(() => setMessageGone(0), 6000)
    return () => window.clearTimeout(timer)
  }, [messageGone])
  const searchReturnFocusRef = useRef<HTMLElement | null>(null)
  const openSearch = useCallback(() => {
    const focused = document.activeElement
    searchReturnFocusRef.current = focused instanceof HTMLElement && focused !== document.body ? focused : null
    setSearchOpen(true)
  }, [])
  const closeSearch = useCallback((restoreFocus: boolean) => {
    setSearchOpen(false)
    const target = searchReturnFocusRef.current
    searchReturnFocusRef.current = null
    if (restoreFocus && target?.isConnected) target.focus({ preventScroll: true })
  }, [])
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (workbenchShortcut(event, shortcutPlatform()) !== 'open-search' || modalUiActive()) return
      event.preventDefault()
      if (!event.repeat) openSearch()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [openSearch])
  // A hit opens its topic; one in background work also opens that work's view. Either Chat
  // scrolls to the message once its history is ready. The topic's composer takes focus; the
  // background work's view is read-only and focuses its Close button.
  const openHit = useCallback((hit: MessageHit) => {
    if (!leaveSettings()) { closeSearch(true); return }
    closeSearch(false)
    setMessageGone(0)
    const topic = hit.topicId || hit.sessionId
    if (topic !== topicId) { openTopic(topic); setTopicName(hit.topicName || null) }
    if (hit.sessionId === topic) setDetail(null)
    else setDetail({ id: hit.sessionId, displayName: hit.displayName ?? null })
    if (hit.anchorSeq) requestMessageReveal(hit.sessionId, hit.anchorSeq, { current: beginJump(), onUnavailable: () => setMessageGone(Date.now()) })
    if (hit.sessionId === topic) beginComposerFocus()(topic)
  }, [closeSearch, openTopic, topicId])

  // A Session a command opened (`/session new`, `/fork --attach`): a topic (a top-level Session
  // of the topics' Agent) becomes the topic, a child of this topic opens in the read-only view,
  // and any other Session stays where it is (the command's reply names it).
  const openCommandSession = useCallback((sessionId: string, parentSessionId: string | null, agentId: string | null) => {
    if (parentSessionId) {
      if (parentSessionId === topicId || subtree?.sessions.some(session => session.id === parentSessionId)) setDetail({ id: sessionId, displayName: null })
      return
    }
    if (agentId !== (isMember() ? workAgents()[0] : TOPIC_AGENT) || sessionId === topicId) return
    openTopic(sessionId); setTopicName(null)
    // The command was typed in the composer this replaces.
    focusComposer()
  }, [openTopic, subtree, topicId])

  const aboveInput = useMemo(() => (
    <SimpleTopicPanel subtree={subtree} onChanged={reload} onOpenChild={openCard} openChildId={child?.id ?? null} cardMemory={cardMemory} isMobile={isMobile} sendKeyMode={preferences.sendKeyMode} />
  ), [subtree, reload, openCard, child?.id, cardMemory, isMobile, preferences.sendKeyMode])

  // Desktop: Ctrl/Cmd+B folds the sidebar to its rail, as in full mode.
  useEffect(() => {
    if (isMobile) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (workbenchShortcut(event, shortcutPlatform()) !== 'toggle-sidebar' || modalUiActive()) return
      event.preventDefault()
      if (!event.repeat) toggleSidebar()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isMobile, toggleSidebar])

  const openDrawer = useCallback(() => setDrawerOpen(true), [])
  const closeDrawer = useCallback(() => setDrawerOpen(false), [])
  useEffect(() => { if (!isMobile) setDrawerOpen(false) }, [isMobile])

  // Phone: while the drawer, topic detail or Settings is open, one history entry is
  // ours, so Back closes the topmost of them instead of leaving the page; closing them otherwise
  // gives the entry back. Going from one to another (the drawer to a view) keeps the entry.
  const overlayOpen = isMobile && (drawerOpen || !!detail || setupNonce > 0)
  const [historyTick, setHistoryTick] = useState(0)
  // Giving the entry back is not the user's Back: its popstate closes nothing (for example when a
  // wider window ends the phone layout while Settings or a view stays open).
  const reclaiming = useRef(false)
  useEffect(() => {
    const ours = window.history.state?.[OVERLAY_STATE] === true
    if (overlayOpen && !ours) window.history.pushState({ ...(window.history.state ?? {}), [OVERLAY_STATE]: true }, '')
    else if (!overlayOpen && ours) { reclaiming.current = true; window.history.back() }
  }, [overlayOpen, historyTick])
  const overlays = useRef({ setup: false, detail: false, drawer: false })
  useEffect(() => { overlays.current = { setup: setupNonce > 0, detail: !!detail, drawer: drawerOpen } }, [setupNonce, detail, drawerOpen])
  useEffect(() => {
    const onPop = () => {
      const before = visits.current
      let now = readVisits()
      // Left below a topic the user has chosen since.
      if (now.some(visit => endedVisits.current.has(visit.id))) { endVisits(endedVisits.current); now = [] }
      if (reclaiming.current) { reclaiming.current = false; return }
      if (now.length !== before.length) {
        visits.current = now
        setVisiting(now.length > 0)
        const from = now.length < before.length ? before[now.length].from : null
        showTopic(from ? from.topicId : now[now.length - 1].to)
        setTopicName(from?.name || null)
        setDetail(from?.detail ?? null)
        setDrawerOpen(false)
        setHistoryTick(value => value + 1)
        return
      }
      if (window.history.state?.[OVERLAY_STATE] === true) return
      const open = overlays.current
      if (open.setup) { if (confirmDiscardModels()) setSetupNonce(0) }
      else if (open.detail) setDetail(null)
      else if (open.drawer) setDrawerOpen(false)
      // Whatever is still open takes a new entry.
      setHistoryTick(value => value + 1)
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])
  const fromDrawer = useCallback((action: () => void) => () => { if (isMobile) closeDrawer(); action() }, [isMobile, closeDrawer])

  const openBackground = useCallback((item: { session: SubtreeSession; topicId: string; topicName: string | null }) => {
    if (item.topicId !== topicId) { openTopic(item.topicId); setTopicName(item.topicName) }
    setDetail(item.session)
  }, [openTopic, topicId])

  const sidebarProps = {
    instanceName: branding.instanceName,
    topics, topicsLoaded, currentTopicId: topicId, topicMarks, attention, background,
    reminders: { rows: reminders.rows, loaded: reminders.loaded, error: reminders.error },
    newTopicDisabled: !canCreate || creating || paused,
    onNewTopic: fromDrawer(() => void newTopic()),
    onOpenSearch: fromDrawer(openSearch),
    onOpenTopic: (id: string) => { if (isMobile) closeDrawer(); if (id !== topicId) { openTopic(id); setTopicName(null) } },
    onOpenBackground: (item: { session: SubtreeSession; topicId: string; topicName: string | null }) => { if (isMobile) closeDrawer(); openBackground(item) },
    touch: isMobile,
  }
  const accountCard = (variant: 'panel' | 'rail') => (
    <SimpleAccountCard variant={variant} instanceName={branding.instanceName} onOpenSettings={section => { if (isMobile) closeDrawer(); openSettings(section) }} onSwitchToFull={switchToFull} />
  )

  const briefNotes = topicId && !paused ? { target: { id: topicId, title } } : null

  return (
    <PlainPresentationContext.Provider value={true}>
    <LiveCallPanel focused={topicId} open={id => { closeDrawer(); openTopic(id); setTopicName(null) }}
      title={id => [subtree?.root, ...subtree?.sessions ?? [], ...topics].find(session => session?.id === id)?.displayName?.trim() || t('simple.header.untitled')} />
    {pushNotice}
    <div data-simple-app className={`foxwarm-safe-area-shell foxwarm-fixed-viewport-shell flex h-full min-h-0 overflow-hidden bg-fw-canvas ${isMobile ? 'fixed inset-x-0' : ''}`}>
      {!isMobile && (sidebarCollapsed
        ? <SimpleSidebar variant="rail" {...sidebarProps} onToggle={toggleSidebar} account={accountCard('rail')} />
        : <SimpleSidebar variant="panel" {...sidebarProps} onToggle={toggleSidebar} account={accountCard('panel')} />)}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header data-simple-header data-frame-row="inline" data-frame-drag className="flex shrink-0 items-center gap-2 border-b border-fw-border px-3 py-2">
        {isMobile && visiting && <button type="button" data-simple-back onClick={() => window.history.back()} aria-label={t('chat.header.back')} data-tooltip
          className="relative inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-fw-text-strong hover:bg-fw-hover">
          <ArrowLeft className="h-5 w-5" aria-hidden="true" />
        </button>}
        {isMobile && !visiting && <button type="button" data-simple-drawer-open onClick={openDrawer}
          aria-label={attention > 0 ? t('simple.header.menuAttention', { count: attention }) : t('simple.header.menu')} data-tooltip={t('simple.header.menu')}
          className="relative inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-fw-text-strong hover:bg-fw-hover">
          <Menu className="h-5 w-5" aria-hidden="true" />
          {attention > 0 && <span data-simple-attention aria-hidden="true" className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-fw-accent ring-2 ring-fw-canvas" />}
        </button>}
        <h1 data-simple-topic-title className={`min-w-0 flex-1 truncate py-1 text-[15px] font-semibold text-fw-text-strong ${isMobile ? '' : 'px-2'}`} title={title}>{title}</h1>
        {hasBrief(brief) && <button type="button" data-simple-brief onClick={() => setDetail('brief')} aria-expanded={detail === 'brief'}
          className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-sm font-medium text-fw-text-strong hover:bg-fw-hover">
          <NotebookText size={16} aria-hidden="true" />{t('sessionPanel.brief')}
          {briefUnread && <span data-simple-brief-dot className="h-2 w-2 rounded-full bg-fw-accent"><span className="sr-only">{t('sessionPanel.brief.unread')}</span></span>}
        </button>}
        {isMobile && <button type="button" data-simple-new-topic disabled={!canCreate || creating || paused} onClick={() => void newTopic()} aria-label={t('simple.header.newTopic')} {...tooltip({ detail: paused ? t('simple.paused.notice') : undefined })}
          className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-fw-text-strong hover:bg-fw-hover disabled:opacity-50">
          <SquarePen className="h-4 w-4" aria-hidden="true" />
        </button>}
      </header>
      {paused && <PausedNotice />}
      {/* While paused, the notice above explains why no topic could start. */}
      {startError && !paused && <div role="alert" className="shrink-0 bg-fw-danger-surface px-4 py-2 text-sm text-fw-danger">{startError}</div>}
      <main className="min-h-0 flex-1">
        {topicId ? (
          <WebUiImageSessionContext.Provider value={topicId}>
            <Chat key={topicId} sessionId={topicId} webUiIdentityMode={!canWork(subtree?.root?.agent)} canonicalSessionId={topicId} sessionDisplayName={title} surface="simple" aboveInput={aboveInput} onLatestUserInput={noteUserInput}
              sendKeyMode={preferences.sendKeyMode} onSendKeyModeChange={preferences.setSendKeyMode} timelineView="conversation" showUsageBadge={false}
              showUserMessageMetadata={false} showInterAgentMessages={false} showCommentary={preferences.showCommentary} fullWidth={false}
              onOpenModelSettings={isMember() ? undefined : modelKey => openSettings('models', modelKey ? { modelKey } : undefined)} onOpenConnections={() => openSettings('connections')} onOpenCommandSession={openCommandSession} />
          </WebUiImageSessionContext.Provider>
        ) : !startError ? <div className="flex h-full items-center justify-center text-sm text-fw-text-muted">{t('common.loading')}</div> : null}
      </main>
      </div>
      {isMobile && drawerOpen && (
        <SimpleDrawer onClose={closeDrawer}>
          <SimpleSidebar variant="drawer" {...sidebarProps} onToggle={closeDrawer} account={accountCard('panel')} />
        </SimpleDrawer>
      )}
      <DocNotesContext.Provider value={briefNotes}>
      {topicId && detail === 'brief' && <BriefReader key={topicId} id={topicId} stamp={brief} title={title} side={!isMobile} onClose={closeDetail}
        currentNode={subtree?.root?.currentNode} cwd={subtree?.root?.cwd} onOpenCodeFile={fileLinksReady ? openBriefFile : undefined} />}
      </DocNotesContext.Provider>
      {child && (
        <ChildConversationPanel session={child} name={progressCardName(child, t('simple.background.untitled'))} state={progressState(child)} stateLabel={t(STATE_KEYS[progressState(child)])}
          isMobile={isMobile} sendKeyMode={preferences.sendKeyMode} onClose={closeDetail} />
      )}
      {!!messageGone && <NoticeToast data-simple-message-gone onClose={() => setMessageGone(0)}>
        <span className="min-w-0">{t('globalSearch.simple.messageGone')}</span>
      </NoticeToast>}
      {notice && !messageGone && <TopicNoticeToast notice={notice} onDismiss={dismissNotice} onOpen={id => { openTopic(id); setTopicName(null) }} />}
      {searchOpen && <PageCatalog.Provider value={pageCatalog}><GlobalSearchPalette variant="simple" onClose={() => closeSearch(true)} onOpenedPage={() => closeSearch(false)}
        onOpenSession={id => { if (!leaveSettings()) { closeSearch(true); return } closeSearch(false); if (id !== topicId) { openTopic(id); setTopicName(null) } else setDetail(null); beginComposerFocus()(id) }}
        onOpenHit={openHit} /></PageCatalog.Provider>}
      {setupNonce > 0 && (
        <div data-simple-setup className="foxwarm-safe-area-shell foxwarm-fixed-viewport-shell fixed inset-x-0 z-50 flex flex-col bg-fw-canvas">
          <div className="flex shrink-0 justify-end border-b border-fw-border px-3 py-2" data-frame-row="inline" data-frame-drag>
            <button type="button" data-simple-setup-close onClick={() => { if (confirmDiscardModels()) setSetupNonce(0) }} aria-label={t('common.close')} data-tooltip className="inline-flex h-9 w-9 items-center justify-center rounded-full text-fw-text hover:bg-fw-hover">
              <X className="h-5 w-5" aria-hidden="true" />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-hidden">
            <Suspense fallback={<div className="flex h-full items-center justify-center text-sm text-fw-text-muted">{t('common.loading')}</div>}>
              <StandaloneManagement key={setupNonce} simple initialSection={setupSection.section} initialFocus={setupSection.focus} navigationRequest={setupRequest} webUiSettings={brandingLoaded ? branding : undefined}
                onBrandingSaved={setBranding} footer={<MoreSettings onOpen={openFullSettings} />} />
            </Suspense>
          </div>
        </div>
      )}
    </div>
    </PlainPresentationContext.Provider>
  )
}
