import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Search, SquarePen, X } from 'lucide-react'
import GlobalSearchPalette from './components/GlobalSearchPalette'
import { requestMessageReveal, type MessageHit } from './globalSearch'
import { modalUiActive, shortcutPlatform, workbenchShortcut, workbenchShortcutLabel } from './workbenchShortcuts'
import Chat from './components/Chat'
import SimpleMenu from './components/SimpleMenu'
import SimpleTopicPanel from './components/SimpleTopicPanel'
import ChildConversationPanel from './components/ChildConversationPanel'
import { progressCardName } from './components/ProgressCards'
import { FoxwarmMark } from './components/FoxwarmMark'
import { WebUiImageSessionContext } from './components/ImageParts'
import { useChatPreferences, useMobileChatViewport } from './chatPreferences'
import { useTheme } from './theme/useTheme'
import { useI18n } from './i18n/react'
import { API_BASE_PATH } from './config'
import { applyCustomTabIcon, normalizeWebUiBranding, webUiTitle, type WebUiBranding } from './webUiBranding'
import { saveWebUiMode } from './webUiMode'
import { confirmDiscardModels } from './management/modelsDraft'
import { chooseTopic, createTopic, fetchTopics, reusableTopic, loadCardMemory, loadStoredTopic, progressState, storeCardMemory, storeTopic, type CardMemory, type SubtreeSession } from './simpleTopic'
import { useSessionSubtree } from './useSessionSubtree'
import { useTopicActivity, type TopicNotice } from './topicActivity'
import { PlainPresentationContext } from './plainPresentation'
import { useSessionIdleNotifications, type SessionIdleNotificationSession } from './sessionIdleNotifications'
import { AGENTS_CHANGED_EVENT, describeError, notifyAgentsChanged, publishFrozenAgents, transfersApi } from './agentTransfers'

const StandaloneManagement = lazy(() => import('./management/StandaloneManagement'))

/** The Agent whose top-level Sessions are the topics. */
const TOPIC_AGENT = 'main'

/**
 * Whether the topics' Agent is frozen for a transfer (an export from Setup). Read again after
 * transfer actions, and every 30 seconds while frozen, since a Backup export unfreezes by itself.
 */
function useTopicsPaused() {
  const [paused, setPaused] = useState(false)
  const load = useCallback(async () => {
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
    <div role="status" data-simple-topic-notice={notice.kind}
      className="fixed left-1/2 top-14 z-[60] flex max-w-[calc(100vw-2rem)] -translate-x-1/2 items-center gap-2 rounded-full border border-fw-border bg-fw-surface py-1.5 pl-4 pr-1.5 text-sm text-fw-text shadow-lg">
      <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${notice.kind === 'waiting' ? 'bg-fw-warning' : 'bg-fw-accent'}`} />
      <span className="min-w-0 truncate">{t(notice.kind === 'waiting' ? 'simple.notice.waiting' : 'simple.notice.done', { name })}</span>
      <button type="button" data-simple-topic-notice-open onClick={() => { onDismiss(); onOpen(notice.topicId) }} className="shrink-0 rounded-full px-2.5 py-0.5 text-sm font-medium text-fw-accent hover:bg-fw-hover">{t('simple.notice.open')}</button>
      <button type="button" onClick={onDismiss} aria-label={t('common.close')} className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-fw-text-muted hover:bg-fw-hover">
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  )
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
  const [openChild, setOpenChild] = useState<SubtreeSession | null>(null)
  const [setupNonce, setSetupNonce] = useState(0)
  const [branding, setBranding] = useState<WebUiBranding>({ instanceName: '', tabIcon: '' })
  // Setup edits the browser name and icon only once the saved values are known.
  const [brandingLoaded, setBrandingLoaded] = useState(false)
  const { subtree, reload } = useSessionSubtree(topicId)
  const { topicMarks, attention, notice, dismissNotice } = useTopicActivity(topicId)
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
    setOpenChild(session)
    const state = progressState(session)
    if (state === 'failed' || state === 'stopped') updateCardMemory(memory => ({ ...memory, opened: { ...memory.opened, [session.id]: session.lastMessageTime ?? 0 } }))
  }, [updateCardMemory])

  const openTopic = useCallback((sessionId: string) => {
    setTopicId(sessionId)
    setOpenChild(null)
    storeTopic(sessionId)
  }, [])

  const newTopic = useCallback(async () => {
    setCreating(true)
    setStartError(null)
    try {
      // A topic nobody has written in yet is reused, so the pen doesn't pile up empty "New
      // conversation" entries; the composer takes focus either way.
      const empty = reusableTopic(await fetchTopics(20, undefined, { empty: 'only' }).catch(() => []))
      openTopic(empty ?? await createTopic())
      setTopicName(null)
      window.setTimeout(() => document.querySelector<HTMLElement>('[data-simple-app] .foxwarm-chat-root .cm-content')?.focus(), 0)
    }
    catch { setStartError(t('simple.newTopicFailed')) }
    finally { setCreating(false) }
  }, [openTopic, t])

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

  // Open the remembered topic, otherwise the newest; an installation without one starts one.
  useEffect(() => {
    let active = true
    const remembered = loadStoredTopic()
    fetchTopics(20, undefined, { empty: 'hide', current: remembered }).then(topics => {
      if (!active) return
      const chosen = chooseTopic(topics, remembered)
      if (chosen) { openTopic(chosen); setTopicName(topics.find(topic => topic.id === chosen)?.displayName || null) }
      else { noTopicFound.current = true; void newTopic() }
    }).catch(() => { if (active) setStartError(t('simple.menu.topicsFailed')) })
    return () => { active = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    let active = true
    fetch(`${API_BASE_PATH}/webui/settings`).then(response => response.ok ? response.json() : null)
      .then(data => { if (active && data) { setBranding(normalizeWebUiBranding(data.settings)); setBrandingLoaded(true) } }).catch(() => {})
    return () => { active = false }
  }, [])

  // Idle and question notifications follow the topic only; background work reports through it.
  const notified = useMemo(() => subtree?.root ? [subtree.root as SessionIdleNotificationSession] : [], [subtree?.root])
  const visibleTopic = useMemo(() => topicId ? [topicId] : [], [topicId])
  useSessionIdleNotifications(notified, { visibleSessionIds: visibleTopic, onOpenSession: openTopic })

  const rootName = subtree?.root?.displayName?.trim() || topicName?.trim() || ''
  const title = rootName || t('simple.header.untitled')
  // Topics that finished or wait for the user count in the tab title, as in a mail client.
  useEffect(() => {
    const base = webUiTitle(branding.instanceName)
    document.title = attention > 0 ? `(${attention}) ${base}` : base
  }, [branding.instanceName, attention])
  useEffect(() => { applyCustomTabIcon(branding.tabIcon) }, [branding.tabIcon])

  // A card's view follows the card: it closes when that work leaves the topic.
  const child = openChild ? subtree?.sessions.find(session => session.id === openChild.id) ?? openChild : null
  const closeChild = useCallback(() => setOpenChild(null), [])

  const switchToFull = useCallback(async () => {
    // Full mode opens on this conversation.
    const previous = window.location.hash
    if (topicId) window.history.replaceState(null, '', `#session/${encodeURIComponent(topicId)}`)
    try { await saveWebUiMode('full') }
    catch (error) { window.history.replaceState(null, '', previous || window.location.pathname + window.location.search); throw error }
  }, [topicId])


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
  // scrolls to the message once its history is ready.
  const openHit = useCallback((hit: MessageHit) => {
    closeSearch(false)
    setMessageGone(0)
    const topic = hit.topicId || hit.sessionId
    if (topic !== topicId) { openTopic(topic); setTopicName(hit.topicName || null) }
    if (hit.sessionId === topic) setOpenChild(null)
    else setOpenChild({ id: hit.sessionId, displayName: hit.displayName ?? null })
    if (hit.anchorSeq) requestMessageReveal(hit.sessionId, hit.anchorSeq, () => setMessageGone(Date.now()))
  }, [closeSearch, openTopic, topicId])

  const aboveInput = useMemo(() => (
    <SimpleTopicPanel subtree={subtree} onChanged={reload} onOpenChild={openCard} openChildId={child?.id ?? null} cardMemory={cardMemory} isMobile={isMobile} sendKeyMode={preferences.sendKeyMode} />
  ), [subtree, reload, openCard, child?.id, cardMemory, isMobile, preferences.sendKeyMode])

  return (
    <PlainPresentationContext.Provider value={true}>
    <div data-simple-app className="foxwarm-fixed-viewport-shell flex h-full min-h-0 flex-col overflow-hidden bg-fw-canvas">
      <header data-simple-header data-frame-row="inline" data-frame-drag className="flex shrink-0 items-center gap-2 border-b border-fw-border px-3 py-2">
        <FoxwarmMark className="h-6 w-6 shrink-0" />
        <h1 data-simple-topic-title className="min-w-0 flex-1 truncate text-[15px] font-semibold text-fw-text-strong" title={title}>{title}</h1>
        <button type="button" data-simple-search onClick={openSearch} aria-label={t('globalSearch.field')} title={t('globalSearch.fieldTitle', { shortcut: workbenchShortcutLabel('open-search') })}
          className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-fw-text-strong hover:bg-fw-hover">
          <Search className="h-4 w-4" aria-hidden="true" />
        </button>
        <button type="button" data-simple-new-topic disabled={creating || paused} onClick={() => void newTopic()} aria-label={t('simple.header.newTopic')} title={paused ? t('simple.paused.notice') : t('simple.header.newTopic')}
          className={`inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-full text-sm text-fw-text-strong hover:bg-fw-hover disabled:opacity-50 ${isMobile ? 'w-9' : 'border border-fw-border px-3'}`}>
          <SquarePen className="h-4 w-4" aria-hidden="true" />
          {!isMobile && <span>{t('simple.header.newTopic')}</span>}
        </button>
        <SimpleMenu currentTopicId={topicId} onOpenTopic={sessionId => { openTopic(sessionId); setTopicName(null) }} onOpenModels={() => setSetupNonce(value => value + 1)} onSwitchToFull={switchToFull}
          topicMarks={topicMarks} attention={attention} />
      </header>
      {paused && <PausedNotice />}
      {/* While paused, the notice above explains why no topic could start. */}
      {startError && !paused && <div role="alert" className="shrink-0 bg-fw-danger-surface px-4 py-2 text-sm text-fw-danger">{startError}</div>}
      <main className="min-h-0 flex-1">
        {topicId ? (
          <WebUiImageSessionContext.Provider value={topicId}>
            <Chat key={topicId} sessionId={topicId} canonicalSessionId={topicId} sessionDisplayName={title} surface="simple" aboveInput={aboveInput} onLatestUserInput={noteUserInput}
              sendKeyMode={preferences.sendKeyMode} onSendKeyModeChange={preferences.setSendKeyMode} timelineView="conversation" showUsageBadge={false}
              showUserMessageMetadata={false} showInterAgentMessages={false} showCommentary={preferences.showCommentary} fullWidth={preferences.fullWidth}
              onOpenModelSettings={() => setSetupNonce(value => value + 1)} />
          </WebUiImageSessionContext.Provider>
        ) : !startError ? <div className="flex h-full items-center justify-center text-sm text-fw-text-muted">{t('common.loading')}</div> : null}
      </main>
      {child && (
        <ChildConversationPanel sessionId={child.id} name={progressCardName(child, t('simple.background.untitled'))} stateLabel={t(STATE_KEYS[progressState(child)])}
          isMobile={isMobile} sendKeyMode={preferences.sendKeyMode} onClose={closeChild} />
      )}
      {!!messageGone && <div role="status" data-simple-message-gone
        className="fixed left-1/2 top-14 z-[60] flex max-w-[calc(100vw-2rem)] -translate-x-1/2 items-center gap-2 rounded-full border border-fw-border bg-fw-surface py-1.5 pl-4 pr-1.5 text-sm text-fw-text shadow-lg">
        <span className="min-w-0">{t('globalSearch.simple.messageGone')}</span>
        <button type="button" onClick={() => setMessageGone(0)} aria-label={t('common.close')} className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-fw-text-muted hover:bg-fw-hover">
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>}
      {notice && !messageGone && <TopicNoticeToast notice={notice} onDismiss={dismissNotice} onOpen={id => { openTopic(id); setTopicName(null) }} />}
      {searchOpen && <GlobalSearchPalette variant="simple" onClose={() => closeSearch(true)}
        onOpenSession={id => { closeSearch(false); if (id !== topicId) { openTopic(id); setTopicName(null) } else setOpenChild(null) }}
        onOpenHit={openHit} />}
      {setupNonce > 0 && (
        <div data-simple-setup className="fixed inset-0 z-50 flex flex-col bg-fw-canvas">
          <div className="flex shrink-0 justify-end border-b border-fw-border px-3 py-2" data-frame-row="inline" data-frame-drag>
            <button type="button" data-simple-setup-close onClick={() => { if (confirmDiscardModels()) setSetupNonce(0) }} aria-label={t('common.close')} title={t('common.close')} className="inline-flex h-9 w-9 items-center justify-center rounded-full text-fw-text hover:bg-fw-hover">
              <X className="h-5 w-5" aria-hidden="true" />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-hidden">
            <Suspense fallback={<div className="flex h-full items-center justify-center text-sm text-fw-text-muted">{t('common.loading')}</div>}>
              <StandaloneManagement initialSection="models" webUiSettings={brandingLoaded ? branding : undefined}
                onBrandingSaved={setBranding} />
            </Suspense>
          </div>
        </div>
      )}
    </div>
    </PlainPresentationContext.Provider>
  )
}
