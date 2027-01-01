import { isMember } from '../memberAccess'
import type { TimelineView } from '../chatPreferences'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronRight, Code2, Globe, Menu, MoreVertical, NotebookText, Search, Server, ServerOff, Share2, SquareTerminal } from 'lucide-react'
import { useAccountSpace } from '../cloudSpace'
import MemberAccessDialog, { type Notice, type SharedSession } from './MemberAccessDialog'
import { CONTEXT_SCROLLBAR_SETTINGS_EVENT, TURN_RAIL_SETTINGS_EVENT, readContextScrollbarSettings, readShowTurnRail, readTurnRailRange, writeContextScrollbarSettings, writeShowTurnRail, writeTurnRailRange } from '../contextScrollbarSettings'
import { MENU_VIEWPORT_GUTTER, clampAnchoredMenuHorizontally, listenForFocusIntoFrame, readHorizontalViewportBounds } from './menuPositioning'
import { modifierKeyLabel } from '../sendKey'
import BottomSheet from './BottomSheet'
import { NodePagePortsSheet } from './NodePagePorts'
import SegmentedControl from './SegmentedControl'
import TimelineViewSwitch from './TimelineViewSwitch'
import { listenForUserNavigation } from '../appNavigation'
import { useBelowTabStrip } from './WorkbenchPaneContext'
import { useI18n } from '../i18n/react'
import { workbenchShortcutLabel } from '../workbenchShortcuts'
import { usePrimaryPointerCoarse } from '../pointerQueries'
import { useNodeDirectory, usePreviewNode, useSessionNodeProblem } from '../useNodeDirectory'
import { useVoiceMode, writeVoiceMode } from '../voiceMode'
import { useLiveEntry } from './LiveCalls'
import { useToolCardTitleMode, writeToolCardTitleMode } from '../toolCardTitles'

type SendKeyMode = 'modEnter' | 'enter'
type PrewarmMode = 'off' | 'busy' | 'always'

interface PrewarmSetting {
  value: PrewarmMode | null
  effective: PrewarmMode
  background: boolean
  change: (value: PrewarmMode | null) => Promise<void>
}

interface SessionUiSettingsMenuProps {
  /** The whole title, which a phone's header may cut. */
  title?: string
  mobile?: boolean
  session?: SharedSession
  prewarm?: PrewarmSetting
  /** Opens Search in this Chat; gets the menu's button, where focus returns when Search closes. */
  onFind: (trigger: HTMLElement | null) => void
  onOpenCode?: () => void
  onOpenTerminal?: () => void
  /** The phone's context usage row. */
  contextUsage?: ReactNode
  /** The phone's execution Node row; null is a Session without a Node. */
  node?: { sessionId: string; id: string | null; open: () => void }
  /** Dictation and live calls share the composer's voice button when calls are available too. */
  dictationAndCalls?: boolean
  sendKeyMode: SendKeyMode
  onSendKeyModeChange: (mode: SendKeyMode) => void
  timelineView: TimelineView
  onTimelineViewChange: (mode: TimelineView) => void
  showUsageBadge: boolean
  onShowUsageBadgeChange: (enabled: boolean) => void
  showInterAgentMessages?: boolean
  onShowInterAgentMessagesChange?: (enabled: boolean) => void
  showCommentary?: boolean
  onShowCommentaryChange?: (enabled: boolean) => void
  fullWidth?: boolean
  onFullWidthChange?: (enabled: boolean) => void
  showUserMessageMetadata: boolean
  onShowUserMessageMetadataChange: (enabled: boolean) => void
  onOpenDebugInfo?: () => void
  /** Starts choosing messages to delete. */
  onDeleteMessages?: () => void
  sessionPanelOpen?: boolean
  onToggleSessionPanel?: () => void
  onOpenBrief?: () => void
  briefUnread?: boolean
}

function PrewarmControl({ setting }: { setting: PrewarmSetting }) {
  const { t } = useI18n()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const names = {
    default: t('sessionMenu.prewarm.default'), off: t('setup.models.sheet.off'),
    busy: t('setup.models.sheet.prewarmBusy'), always: t('setup.models.sheet.prewarmAlways'),
  }
  const change = async (mode: PrewarmMode | 'default') => {
    const value = mode === 'default' ? null : mode
    if (value === setting.value || saving) return
    setError(null)
    setSaving(true)
    try { await setting.change(value) }
    catch (reason) { setError(reason instanceof Error ? reason.message : t('sessionMenu.prewarm.error')) }
    finally { setSaving(false) }
  }
  return (
    <fieldset disabled={saving} data-session-prewarm className="min-w-0 pb-2">
      <legend className="px-2 py-1.5 text-fw-control text-fw-text">
        {t('sessionMenu.prewarm')}
        {setting.value === null && <span className="text-fw-text-muted"> · {names[setting.effective]}</span>}
      </legend>
      <SegmentedControl label={t('sessionMenu.prewarm')} value={setting.value ?? 'default'} onChange={change}
        attribute="data-compact-prewarm" fill className="[&>button]:flex-auto [&>button]:px-1"
        options={(['default', 'off', 'busy', 'always'] as const).map(value => ({ value, label: names[value] }))} />
      {!setting.background && setting.effective !== 'off' && <p role="status" data-prewarm-warning className="mt-1 px-2 text-fw-small text-fw-warning">{t('sessionMenu.prewarm.warning')}</p>}
      {error && <p role="alert" className="mt-1 px-2 text-fw-small text-fw-danger">{error}</p>}
    </fieldset>
  )
}

function NodeRow({ sessionId, id, open }: { sessionId: string; id: string | null; open: () => void }) {
  const { t } = useI18n()
  const directory = useNodeDirectory({ enabled: id !== null && id !== 'master' })
  const { problem } = useSessionNodeProblem(sessionId, id, directory)
  const Icon = problem || id === null ? ServerOff : Server
  return <button type="button" data-session-action="node" aria-haspopup="dialog" onClick={open}
    className="fw-panel-row flex min-h-fw-menu-item w-full items-center gap-3 px-3 text-left text-fw-control text-fw-text">
    <Icon size={16} aria-hidden="true" className={`shrink-0 ${problem ? 'text-fw-warning' : ''}`} /><span className="shrink-0">{t('sessionMenu.node')}</span>
    <span className="ml-auto flex min-w-0 gap-1.5 text-fw-text-muted"><span className="truncate">{id ?? t('sessionMenu.nodeNone')}</span>{problem && <span className="shrink-0 text-fw-warning">{problem}</span>}</span>
    <ChevronRight size={14} aria-hidden="true" className="shrink-0 text-fw-text-muted" />
  </button>
}

const TIMELINE_VIEW_LABELS = {
  detailed: 'sessionMenu.view.detailed', grouped: 'sessionMenu.view.grouped', conversation: 'sessionMenu.view.conversation',
} as const

export default function SessionUiSettingsMenu({
  mobile = false,
  title,
  session,
  prewarm,
  onFind,
  onOpenCode,
  onOpenTerminal,
  contextUsage,
  node,
  dictationAndCalls = false,
  sendKeyMode,
  onSendKeyModeChange,
  timelineView,
  onTimelineViewChange,
  showUsageBadge,
  onShowUsageBadgeChange,
  showInterAgentMessages = true,
  onShowInterAgentMessagesChange = () => {},
  showCommentary = true,
  onShowCommentaryChange = () => {},
  fullWidth = true,
  onFullWidthChange = () => {},
  showUserMessageMetadata,
  onShowUserMessageMetadataChange,
  onOpenDebugInfo,
  onDeleteMessages,
  sessionPanelOpen = false,
  onToggleSessionPanel,
  onOpenBrief,
  briefUnread,
}: SessionUiSettingsMenuProps) {
  const belowTabStrip = useBelowTabStrip()
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const canShare = useAccountSpace() && !isMember() && !!session
  const [sharing, setSharing] = useState(false)
  // A phone has no Session panel; the menu opens its web previews.
  const previewNode = usePreviewNode(mobile ? node?.id : null)
  const [showingPorts, setShowingPorts] = useState(false)
  const [shared, setShared] = useState<Notice | null>(null)
  useEffect(() => {
    if (!shared) return
    const timer = window.setTimeout(() => setShared(null), 4000)
    return () => window.clearTimeout(timer)
  }, [shared])
  const [contextScrollbarSettings, setContextScrollbarSettings] = useState(readContextScrollbarSettings)
  const [showTurnRail, setShowTurnRail] = useState(readShowTurnRail)
  const [turnRailRange, setTurnRailRange] = useState(readTurnRailRange)
  const toolCardTitles = useToolCardTitleMode()
  const voiceMode = useVoiceMode()
  const live = useLiveEntry()
  const switchesVoice = dictationAndCalls && !!live?.status?.enabled
  const touch = usePrimaryPointerCoarse()
  const [menuOffset, setMenuOffset] = useState(0)
  const [menuPositioned, setMenuPositioned] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const modifierLabel = modifierKeyLabel()
  const toggleRowClass = 'fw-panel-row flex w-full items-center justify-between px-2 py-1.5 text-left text-xs text-fw-text'

  useEffect(() => {
    const sync = () => { setContextScrollbarSettings(readContextScrollbarSettings()); setShowTurnRail(readShowTurnRail()); setTurnRailRange(readTurnRailRange()) }
    window.addEventListener(CONTEXT_SCROLLBAR_SETTINGS_EVENT, sync)
    window.addEventListener(TURN_RAIL_SETTINGS_EVENT, sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(CONTEXT_SCROLLBAR_SETTINGS_EVENT, sync)
      window.removeEventListener(TURN_RAIL_SETTINGS_EVENT, sync)
      window.removeEventListener('storage', sync)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    // The phone sheet is portaled out of the root and closes from its own backdrop.
    const handlePointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node) && !menuRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    const close = () => setOpen(false)
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleEscape)
    // Back, Forward or a typed hash shows another page.
    const stopNavigation = listenForUserNavigation(close)
    const stopFrameFocus = listenForFocusIntoFrame(close)
    return () => {
      stopFrameFocus()
      stopNavigation()
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleEscape)
    }
  }, [open])

  useLayoutEffect(() => {
    if (!open || mobile) {
      setMenuOffset(0)
      setMenuPositioned(false)
      return
    }
    let animationFrame = 0
    let lastGeometry = ''
    let lastRoom = ''
    const updatePosition = () => {
      const anchor = rootRef.current
      const menu = menuRef.current
      if (!anchor || !menu) return
      const viewport = readHorizontalViewportBounds()
      const chatRect = anchor.closest<HTMLElement>('.foxwarm-chat-root')?.getBoundingClientRect()
      const bounds = chatRect
        ? { left: Math.max(viewport.left, chatRect.left), right: Math.min(viewport.right, chatRect.right) }
        : viewport
      const safeBounds = bounds.right > bounds.left ? bounds : viewport
      menu.style.maxWidth = `${Math.max(0, safeBounds.right - safeBounds.left - MENU_VIEWPORT_GUTTER * 2)}px`
      const anchorRect = anchor.getBoundingClientRect()
      const menuRect = menu.getBoundingClientRect()
      // The Chat clips its contents, so with a terminal or another pane below it the panel must end
      // above the Chat's bottom edge and scroll the rest instead of hiding it.
      const room = chatRect ? `${Math.max(0, Math.floor(chatRect.bottom - menuRect.top - MENU_VIEWPORT_GUTTER))}px` : ''
      if (room !== lastRoom) {
        lastRoom = room
        if (room) menu.style.setProperty('--foxwarm-session-menu-room', room)
        else menu.style.removeProperty('--foxwarm-session-menu-room')
      }
      const geometry = [anchorRect.left, anchorRect.right, menuRect.width, safeBounds.left, safeBounds.right].join(':')
      if (geometry !== lastGeometry) {
        lastGeometry = geometry
        const placement = clampAnchoredMenuHorizontally({
          anchorLeft: anchorRect.left,
          anchorRight: anchorRect.right,
          menuWidth: menuRect.width,
          viewport: safeBounds,
          align: 'end',
        })
        setMenuOffset(current => Math.abs(current - placement.offset) < 0.25 ? current : placement.offset)
        setMenuPositioned(true)
      }
    }
    const watchGeometry = () => {
      updatePosition()
      animationFrame = window.requestAnimationFrame(watchGeometry)
    }
    watchGeometry()
    return () => window.cancelAnimationFrame(animationFrame)
  }, [open, mobile])

  const toggle = (enabled: boolean) => (
    <span className={`ml-3 inline-flex h-4 w-7 items-center rounded-full transition ${enabled ? 'bg-fw-accent' : 'bg-fw-border-strong dark:bg-fw-text'}`}>
      <span className={`h-3 w-3 rounded-full bg-fw-surface transition ${enabled ? 'translate-x-3.5' : 'translate-x-0.5'}`} />
    </span>
  )
  // One switch for both placements: the Chat list on desktop, Advanced on a phone.
  const usageSwitch = (
    <button type="button" role="switch" aria-checked={showUsageBadge} data-session-ui-show-usage onClick={() => onShowUsageBadgeChange(!showUsageBadge)} className={toggleRowClass}>
      <span>{t('sessionMenu.showUsage')}</span>{toggle(showUsageBadge)}
    </button>
  )

  // One panel body for both placements: a popover under the button, a bottom sheet on a phone.
  const body = (
    <>
          <div className="border-b border-fw-border p-2">
            {[
              {key: 'brief', label: t('sessionPanel.brief'), icon: NotebookText, action: onOpenBrief},
              {key: 'find', label: t('chat.header.find'), icon: Search, action: () => onFind(triggerRef.current)},
              {key: 'share', label: t('members.share.action'), icon: Share2, action: canShare ? () => setSharing(true) : undefined},
              {key: 'code', label: 'Code', icon: Code2, action: mobile ? onOpenCode : undefined},
              {key: 'previews', label: t('previews.webPages'), icon: Globe, action: previewNode ? () => setShowingPorts(true) : undefined},
              {key: 'terminal', label: t('chat.header.terminal'), icon: SquareTerminal, action: mobile ? onOpenTerminal : undefined},
            ].filter(item => item.action).map(({key, label, icon: Icon, action}) => <button key={key} data-session-action={key} type="button" onClick={() => {setOpen(false); action?.()}}
              className="fw-panel-row flex min-h-fw-menu-item w-full items-center gap-3 px-3 text-left text-fw-control text-fw-text"><Icon size={16} />{label}
                {key === 'brief' && briefUnread && <span className="ml-auto h-2 w-2 rounded-full bg-fw-accent"><span className="sr-only">{t('sessionPanel.brief.unread')}</span></span>}
                {key === 'find' && !touch && <kbd className="ml-auto shrink-0 font-sans text-fw-caption text-fw-text-muted">{workbenchShortcutLabel('find-in-chat')}</kbd>}
              </button>)}
            {mobile && node && <NodeRow {...node} open={() => { setOpen(false); node.open() }} />}
            {mobile && contextUsage}
          </div>
          <div className="border-b border-fw-border px-4 py-3 dark:border-fw-border">
            <div className="mb-2 text-xs font-medium text-fw-text-muted">{t('sessionMenu.chat')}</div>
            <div className="space-y-1">
              {onToggleSessionPanel && <button type="button" role="switch" aria-checked={sessionPanelOpen} data-session-menu-panel onClick={() => { setOpen(false); onToggleSessionPanel() }} className={toggleRowClass}>
                <span>{t('sessionPanel.menuItem')} <span className="text-fw-text-subtle">{workbenchShortcutLabel('toggle-session-panel')}</span></span>{toggle(sessionPanelOpen)}
              </button>}
              {/* The phone header has no room for the view switch: the sheet names the views in a row of their own.
                  A narrow desktop pane hides the header switch, and the panel shows the same icons in one row,
                  like the settings menu's color mode; the container band that shows one hides the other. */}
              {mobile ? <fieldset data-session-ui-timeline-view className="min-w-0 pb-2">
                <legend className="px-2 py-1.5 text-xs text-fw-text">{t('sessionMenu.timelineView')}</legend>
                <SegmentedControl label={t('sessionMenu.timelineView')} value={timelineView} onChange={onTimelineViewChange} attribute="data-timeline-view" fill
                  options={(['conversation', 'grouped', 'detailed'] as const).map(mode => ({ value: mode, label: t(TIMELINE_VIEW_LABELS[mode]) }))} />
              </fieldset> : <div data-session-ui-timeline-view className="foxwarm-chat-below-sm">
                <div className="flex items-center justify-between gap-2 py-0.5 pl-2">
                  <span className="text-xs text-fw-text">{t('sessionMenu.timelineView')}</span>
                  <TimelineViewSwitch view={timelineView} onChange={onTimelineViewChange} size="compact" attribute="data-timeline-view" />
                </div>
              </div>}
              {/* Detailed and Grouped only: Conversation headers keep their own purpose line. */}
              {timelineView !== 'conversation' && <fieldset data-session-ui-tool-titles className="min-w-0 pb-2">
                <legend className="px-2 py-1.5 text-xs text-fw-text">{t('sessionMenu.toolTitles')}</legend>
                <SegmentedControl label={t('sessionMenu.toolTitles')} value={toolCardTitles} onChange={writeToolCardTitleMode} attribute="data-tool-titles" fill
                  options={(['summary', 'command'] as const).map(mode => ({ value: mode, label: t(mode === 'summary' ? 'sessionMenu.toolTitles.summary' : 'sessionMenu.toolTitles.command') }))} />
              </fieldset>}
              {timelineView === 'conversation' && <>
                <button type="button" role="switch" aria-checked={showInterAgentMessages} onClick={() => onShowInterAgentMessagesChange(!showInterAgentMessages)} className={toggleRowClass}>
                  <span>{t('sessionMenu.showInterAgent')}</span>{toggle(showInterAgentMessages)}
                </button>
                <button type="button" role="switch" aria-checked={showCommentary} onClick={() => onShowCommentaryChange(!showCommentary)} className={toggleRowClass}>
                  <span>{t('sessionMenu.showCommentary')}</span>{toggle(showCommentary)}
                </button>
              </>}
              <button type="button" role="switch" aria-checked={fullWidth} onClick={() => onFullWidthChange(!fullWidth)} className={toggleRowClass}>
                <span>{t('sessionMenu.fullWidth')}</span>{toggle(fullWidth)}
              </button>
              {!mobile && usageSwitch}
              {timelineView === 'conversation' ? <>
                <button type="button" role="switch" aria-checked={showTurnRail} onClick={() => writeShowTurnRail(!showTurnRail)} className={toggleRowClass}>
                  <span>{t('turnRail.show')}</span>{toggle(showTurnRail)}
                </button>
                {/* A sub-option of the turn scrollbar: indented under it, and hidden while the rail is off,
                    like the Conversation-only switches above, because the range only applies to a shown rail. */}
                {showTurnRail && (
                  <div data-session-ui-turn-rail-range className="ml-3 border-l border-fw-border pl-1">
                    <button type="button" role="switch" aria-checked={turnRailRange === 'all'} onClick={() => writeTurnRailRange(turnRailRange === 'all' ? 'nearby' : 'all')} className={toggleRowClass}>
                      <span>{t('turnRail.showAll')}</span>{toggle(turnRailRange === 'all')}
                    </button>
                  </div>
                )}
              </> : (
                <button
                  type="button"
                  role="switch"
                  aria-checked={contextScrollbarSettings.showMinimap}
                  disabled={contextScrollbarSettings.showMinimap && !contextScrollbarSettings.showScrollbar}
                  onClick={() => {
                    const next = { ...contextScrollbarSettings, showMinimap: !contextScrollbarSettings.showMinimap }
                    setContextScrollbarSettings(writeContextScrollbarSettings(next))
                  }}
                  className={`${toggleRowClass} disabled:cursor-not-allowed disabled:opacity-50`}
                >
                  <span>{t('contextScrollbar.showMinimap')}</span>{toggle(contextScrollbarSettings.showMinimap)}
                </button>
              )}
            </div>
          </div>

          {/* Rarely needed: message metadata, the send key and the Session's debug snapshot; on a phone also usage. */}
          <details data-session-ui-advanced className="px-4 py-3">
            <summary className="cursor-pointer select-none text-xs font-medium text-fw-text-muted hover:text-fw-text">{t('sessionMenu.advanced')}</summary>
            <div className="mt-2 space-y-1">
              {mobile && usageSwitch}
              {prewarm && <PrewarmControl key={session?.id} setting={prewarm} />}
              <button type="button" onClick={() => onShowUserMessageMetadataChange(!showUserMessageMetadata)} className={toggleRowClass}>
                <span>{t('sessionMenu.showMetadata')}</span>{toggle(showUserMessageMetadata)}
              </button>
              {/* The composer switches these by a long press, which not everyone can do or finds. */}
              {mobile && switchesVoice && <fieldset data-session-ui-voice className="min-w-0 pb-1">
                <legend className="px-2 py-1.5 text-xs text-fw-text">{t('sessionMenu.voice')}</legend>
                <SegmentedControl label={t('sessionMenu.voice')} value={voiceMode} onChange={writeVoiceMode} attribute="data-voice-mode" fill
                  options={[{ value: 'dictation' as const, label: t('composer.voice.dictation') }, { value: 'call' as const, label: t('composer.live.dial') }]} />
              </fieldset>}
              <fieldset data-session-ui-send-key className="min-w-0 pb-1">
                <legend className="px-2 py-1.5 text-xs text-fw-text">{t('sessionMenu.input')}</legend>
                <SegmentedControl label={t('sessionMenu.input')} value={sendKeyMode} onChange={onSendKeyModeChange} attribute="data-send-key" fill
                  options={([
                    { value: 'modEnter' as const, label: `${modifierLabel}+Enter` },
                    { value: 'enter' as const, label: 'Enter' },
                  ]).map(option => ({ ...option, title: t('sessionMenu.sendKey', { key: option.label }) }))} />
              </fieldset>
              {onOpenDebugInfo && <button
                type="button"
                onClick={() => {
                  setOpen(false)
                  onOpenDebugInfo()
                }}
                className="fw-panel-row w-full px-2 py-1.5 text-left text-xs text-fw-text"
              >
                {t('sessionMenu.debugInfo')}
              </button>}
              {onDeleteMessages && <button
                type="button"
                data-session-ui-delete-messages
                onClick={() => {
                  setOpen(false)
                  onDeleteMessages()
                }}
                className="fw-panel-row w-full px-2 py-1.5 text-left text-xs text-fw-text"
              >
                {t('sessionMenu.deleteMessages')}
              </button>}
            </div>
          </details>
    </>
  )

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        ref={triggerRef}
        data-session-options
        onClick={() => setOpen(current => !current)}
        className={`${mobile ? 'inline-flex h-11 w-11 items-center justify-center' : belowTabStrip ? 'p-1.5' : 'p-2'} rounded-lg text-fw-text hover:bg-fw-hover hover:text-fw-text-strong dark:text-fw-text-muted dark:hover:bg-fw-hover dark:hover:text-fw-text-inverse`}
        data-tooltip={t('sessionMenu.title')}
        aria-label={t(mobile && briefUnread ? 'sessionPanel.brief.menuUnread' : 'sessionMenu.open')}
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        {mobile ? <MoreVertical size={20} /> : <Menu size={20} />}
        {mobile && briefUnread && <span data-session-menu-brief-dot aria-hidden="true" className="pointer-events-none absolute right-2 top-2 h-2 w-2 rounded-full border border-fw-surface bg-fw-accent" />}
      </button>
      {showingPorts && previewNode && <NodePagePortsSheet key={previewNode.id} node={previewNode} onClose={() => setShowingPorts(false)} />}
      {sharing && session && <MemberAccessDialog key={session.id} session={session} onClose={() => setSharing(false)} onSaved={done => { setSharing(false); setShared(done) }} />}
      {shared && !open && <p role="status" className="fw-popover absolute right-0 z-50 mt-2 w-64 break-words p-3 text-fw-control text-fw-text">
        {shared.kind === 'sent' ? t('members.invite.sent', { name: shared.name }) : t('members.share.done', { name: shared.name })}
      </p>}
      {open && (mobile ? (
        <BottomSheet panelRef={menuRef} onClose={() => setOpen(false)} data-session-ui-settings-menu="" aria-label={t('sessionMenu.title')}
          heading={title && <div data-session-menu-title className="shrink-0 break-words border-b border-fw-border px-5 pb-3 pt-1 text-fw-ui font-semibold text-fw-text-strong">{title}</div>}>
          {body}
        </BottomSheet>
      ) : (
        <div
          ref={menuRef}
          data-session-ui-settings-menu
          className="absolute right-0 z-50 mt-2 max-h-[min(36rem,calc(var(--foxwarm-app-height,100vh)-5rem),var(--foxwarm-session-menu-room,100vh))] w-72 overflow-y-auto fw-popover"
          style={{ transform: `translateX(${menuOffset}px)`, visibility: menuPositioned ? 'visible' : 'hidden' }}
        >
          {body}
        </div>
      ))}
    </div>
  )
}

