// The Session panel: an optional right side bar for the context Session. Its sections show the
// requests waiting on the user across the Session's subtree and the Session's child Sessions.
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, ChevronRight, MessageCircleQuestion, Network, PanelRight, X } from 'lucide-react'
import { QuestionDockView, type DockItem } from './QuestionCard'
import { topicDockItems } from './SimpleTopicPanel'
import { StateIcon, progressCardName } from './ProgressCards'
import { useSessionSubtree } from '../useSessionSubtree'
import { loadCardMemory, storeCardMemory, type CardMemory, type ProgressState, type SubtreeSession, type TopicSubtree } from '../simpleTopic'
import { resolveDetailedRowStatus } from '../sessionListFields'
import { SESSION_PANEL_GAP, clampSessionPanelWidth, sessionPanelChildRows, sessionPanelMode, useSessionPanelPreference, type SessionPanelSection } from '../sessionPanel'
import { requestSessionDock } from '../sessionDockRequests'
import { normalizeNodeId } from '../nodeTargets'
import { listenForFocusIntoFrame } from './menuPositioning'
import type { SendKeyMode } from '../chatPreferences'
import { formatAge } from '../i18n/format'
import { useI18n } from '../i18n/react'

/** Closes a floating panel once it has opened a Chat, so the Chat isn't left underneath it. */
const AfterNavigateContext = createContext<() => void>(() => {})

const sessionName = (session: SubtreeSession | undefined, fallback: string) => session ? progressCardName(session, fallback) : fallback

function Section({ id, title, count, children }: { id: SessionPanelSection; title: string; count: number; children: ReactNode }) {
  const [preference, update] = useSessionPanelPreference()
  const collapsed = preference.collapsed[id] === true
  return (
    <section data-session-panel-section={id} className="border-b border-fw-border-muted py-1 last:border-b-0 dark:border-fw-border">
      <button type="button" aria-expanded={!collapsed}
        onClick={() => update(current => ({ collapsed: { ...current.collapsed, [id]: collapsed ? undefined : true } }))}
        className="flex h-8 w-full items-center gap-1 px-2.5 text-left text-[11px] font-semibold uppercase tracking-wide text-fw-text-muted hover:text-fw-text-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40">
        {collapsed ? <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /> : <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
        <span className="truncate">{title}</span>
        <span className="ml-0.5 font-medium normal-case tracking-normal text-fw-text-subtle">{count}</span>
      </button>
      {!collapsed && children}
    </section>
  )
}

/** The status line of a child row: the Sidebar's Detailed row status, else the card state. */
function ChildStatus({ session, state, now }: { session: SubtreeSession; state: ProgressState; now: number }) {
  const { t } = useI18n()
  const status = resolveDetailedRowStatus(session, now)
  const tone = !status ? 'text-fw-text-muted'
    : status.tone === 'danger' ? 'text-fw-danger' : status.tone === 'warning' ? 'text-fw-warning' : 'text-fw-text-muted'
  const text = !status ? (state === 'stopped' ? t('sessionPanel.state.stopped') : state === 'done' ? t('sessionPanel.state.done') : '')
    : status.kind === 'excerpt' ? status.text
      : status.kind === 'runtime' ? [status.label, status.elapsed].filter(Boolean).join(' · ')
        : status.label
  if (!text) return null
  return <div data-session-panel-status className={`truncate text-xs leading-[17px] ${tone}`} title={status && 'title' in status && status.title ? status.title : text}>{text}</div>
}

function ChildRows({ subtree, memory, onOpen }: { subtree: TopicSubtree; memory: CardMemory; onOpen: (session: SubtreeSession) => void }) {
  const { t } = useI18n()
  const [preference, update] = useSessionPanelPreference()
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])
  const { rows, finished } = useMemo(() => sessionPanelChildRows(subtree, memory, preference.showFinished), [subtree, memory, preference.showFinished])
  const rootNode = normalizeNodeId(subtree.root?.currentNode)
  if (!subtree.sessions.length) return <div className="px-4 py-1.5 text-xs text-fw-text-muted">{t('sessionPanel.noChildren')}</div>
  return (
    <div className="pb-1">
      <ul className="m-0 list-none p-0">
        {rows.map(({ session, state, depth }) => {
          const name = sessionName(session, session.id)
          const node = session.currentNode ? normalizeNodeId(session.currentNode) : null
          return (
            <li key={session.id}>
              <button type="button" data-session-panel-child={session.id} data-progress-state={state}
                aria-label={t('sessionPanel.open', { name })} title={session.id}
                onClick={() => onOpen(session)}
                style={{ paddingLeft: 14 + Math.min(depth, 4) * 16 }}
                className="mx-1.5 flex w-[calc(100%-0.75rem)] min-w-0 items-start gap-2 rounded-lg py-1.5 pr-3 text-left hover:bg-fw-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40">
                <span className="flex h-5 w-4 shrink-0 items-center justify-center"><StateIcon state={state} /></span>
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-center gap-1.5 text-[13.5px] leading-5 text-fw-text-strong">
                    <span className="min-w-0 truncate">{name}</span>
                    {node && node !== rootNode && <span data-session-panel-node={node} title={t('chat.header.node', { node })} className="inline-flex min-w-0 max-w-[8rem] shrink items-center gap-1 rounded-md border border-fw-border px-1 font-mono text-[10.5px] leading-[15px] text-fw-text dark:border-fw-border-strong"><Network className="h-3 w-3 shrink-0" aria-hidden="true" /><span className="truncate">{node}</span></span>}
                    {session.lastMessageTime ? <span className="ml-auto shrink-0 pl-1.5 text-[11.5px] text-fw-text-subtle">{formatAge(session.lastMessageTime, now)}</span> : null}
                  </span>
                  <ChildStatus session={session} state={state} now={now} />
                </span>
              </button>
            </li>
          )
        })}
      </ul>
      {finished > 0 && (
        <button type="button" data-session-panel-finished aria-expanded={preference.showFinished}
          onClick={() => update(current => ({ showFinished: !current.showFinished }))}
          className="mx-1.5 mt-0.5 flex items-center gap-1 rounded-md py-1 pl-[38px] pr-3 text-xs text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong">
          {preference.showFinished ? <ChevronDown className="h-3 w-3" aria-hidden="true" /> : <ChevronRight className="h-3 w-3" aria-hidden="true" />}
          {preference.showFinished ? t('sessionPanel.hideFinished') : t('sessionPanel.showFinished', { count: finished })}
        </button>
      )}
      {subtree.truncated && <div className="px-4 pt-1 text-xs text-fw-text-subtle">{t('sessionPanel.truncated', { shown: subtree.sessions.length, total: subtree.total })}</div>}
    </div>
  )
}

export interface SessionPanelProps {
  /** The context Session the panel follows (its canonical ID). */
  sessionId: string
  title: string
  sendKeyMode: SendKeyMode
  onOpenSession: (sessionId: string) => void
  onClose: () => void
}

export default function SessionPanel({ sessionId, title, sendKeyMode, onOpenSession, onClose }: SessionPanelProps) {
  const { t } = useI18n()
  const { subtree, reload } = useSessionSubtree(sessionId)
  const afterNavigate = useContext(AfterNavigateContext)
  const [memory, setMemory] = useState<CardMemory>(() => loadCardMemory(sessionId))
  useEffect(() => setMemory(loadCardMemory(sessionId)), [sessionId])
  const sessions = subtree?.sessions
  const nameOf = useCallback((id: string) => sessionName(sessions?.find(session => session.id === id), id), [sessions])
  // The subtree's other Sessions; this Session's own requests stay in its Chat's dock.
  const items = useMemo<DockItem[]>(() => topicDockItems([], subtree, '', reload).map(item => {
    const group = subtree?.requests.find(entry => entry.sessionId === item.sessionId)
    return { ...item, ownerLabel: group?.displayName?.trim() || nameOf(item.sessionId) }
  }), [subtree, reload, nameOf])
  const own = subtree?.requests.find(group => group.sessionId === subtree.sessionId)
  const ownCount = (own?.questions.length ?? 0) + (own?.approvals.length ?? 0)
  const ownFirst = own?.approvals[0]?.id ?? own?.questions[0]?.id

  const openChild = (session: SubtreeSession) => {
    const next = { ...memory, opened: { ...memory.opened, [session.id]: session.lastMessageTime ?? Date.now() } }
    setMemory(next)
    storeCardMemory(sessionId, next)
    onOpenSession(session.id)
    afterNavigate()
  }

  return (
    <aside data-session-panel={sessionId} aria-label={t('sessionPanel.label', { name: title })} className="flex h-full min-h-0 w-full flex-col overflow-hidden rounded-[10px] border border-fw-border bg-fw-surface">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-fw-border pl-3.5 pr-2">
        <PanelRight className="h-3.5 w-3.5 shrink-0 text-fw-text-muted" aria-hidden="true" />
        <span data-session-panel-title className="min-w-0 flex-1 truncate text-sm font-semibold text-fw-text-strong" title={sessionId}>{title}</span>
        <button type="button" onClick={onClose} title={t('sessionPanel.hide')} aria-label={t('sessionPanel.hide')}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40">
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto py-1" data-session-panel-body>
        {(items.length > 0 || ownCount > 0) && (
          <Section id="requests" title={t('sessionPanel.requests')} count={items.length + ownCount}>
            <div className="px-2 pb-1">
              {ownCount > 0 && ownFirst && (
                <div data-session-panel-own-requests className="mb-1.5 flex min-w-0 items-center gap-2 rounded-lg px-2 py-1 text-xs text-fw-text">
                  <MessageCircleQuestion className="h-3.5 w-3.5 shrink-0 text-fw-warning" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">{t('sessionPanel.ownRequests', { count: ownCount })}</span>
                  <button type="button" onClick={() => { onOpenSession(sessionId); requestSessionDock(sessionId, ownFirst); afterNavigate() }}
                    className="shrink-0 rounded-md px-2 py-0.5 font-medium text-fw-accent hover:bg-fw-hover">{t('sessionPanel.showInDock')}</button>
                </div>
              )}
              {items.length > 0 && <QuestionDockView items={items} resetKey={sessionId} sendKeyMode={sendKeyMode} />}
            </div>
          </Section>
        )}
        <Section id="children" title={t('sessionPanel.children')} count={subtree ? subtree.total : 0}>
          {subtree ? <ChildRows subtree={subtree} memory={memory} onOpen={openChild} /> : <div className="px-4 py-1.5 text-xs text-fw-text-muted">{t('common.loading')}</div>}
        </Section>
      </div>
    </aside>
  )
}

type RowBox = { top: number; right: number; width: number; height: number }

/**
 * Places the panel at the right of the workbench row: docked beside the panes while they keep
 * enough width, otherwise floating over them (portaled above the workbench content layer). The
 * left edge resizes it; a floating panel closes on Escape or a press elsewhere in the app.
 */
export function SessionPanelFrame({ row, width, onWidthChange, onClose, children }: {
  row: HTMLElement | null
  width: number
  onWidthChange: (width: number) => void
  onClose: () => void
  children: ReactNode
}) {
  const { t } = useI18n()
  const [box, setBox] = useState<RowBox | null>(null)
  // While dragging, the width follows the pointer but the mode stays the one the drag started
  // in: switching would unmount the separator that holds the pointer capture.
  const [drag, setDrag] = useState<{ width: number; mode: 'docked' | 'overlay' } | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const current = drag?.width ?? width
  useLayoutEffect(() => {
    if (!row) return
    const measure = () => {
      const rect = row.getBoundingClientRect()
      setBox(previous => previous && previous.top === rect.top && previous.right === rect.right && previous.width === rect.width && previous.height === rect.height
        ? previous : { top: rect.top, right: rect.right, width: rect.width, height: rect.height })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(row)
    window.addEventListener('resize', measure)
    return () => { observer.disconnect(); window.removeEventListener('resize', measure) }
  }, [row])
  const mode = drag?.mode ?? (box ? sessionPanelMode(box.width, current) : 'docked')
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEffect(() => {
    if (mode !== 'overlay') return
    const inside = (target: EventTarget | null) => target instanceof Node && !!panelRef.current?.contains(target)
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null
      if (!target || inside(target) || target.closest('[data-status-session-panel]')) return
      // Presses in the app and its content close it; menus and dialogs portaled elsewhere don't.
      if (target.closest('#root, [data-workbench-content-layer]')) closeRef.current()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && inside(document.activeElement)) closeRef.current()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    // Presses inside an iframe (Code) never reach this document; its taking focus stands in.
    const stopFrameFocus = listenForFocusIntoFrame(() => closeRef.current())
    return () => { stopFrameFocus(); document.removeEventListener('pointerdown', onPointerDown, true); document.removeEventListener('keydown', onKeyDown) }
  }, [mode])
  const afterNavigate = useCallback(() => { if (mode === 'overlay') closeRef.current() }, [mode])

  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    const handle = event.currentTarget
    const startX = event.clientX
    const startWidth = current
    const startMode = mode
    let latest = startWidth
    handle.setPointerCapture(event.pointerId)
    setDrag({ width: startWidth, mode: startMode })
    const move = (next: PointerEvent) => { latest = clampSessionPanelWidth(startWidth + startX - next.clientX); setDrag({ width: latest, mode: startMode }) }
    let ended = false
    const end = () => {
      if (ended) return
      ended = true
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', end)
      handle.removeEventListener('pointercancel', end)
      handle.removeEventListener('lostpointercapture', end)
      setDrag(null)
      onWidthChange(latest)
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', end)
    handle.addEventListener('pointercancel', end)
    handle.addEventListener('lostpointercapture', end)
  }
  const resizeByKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.key === 'ArrowLeft' ? 16 : event.key === 'ArrowRight' ? -16 : 0
    if (!step) return
    event.preventDefault()
    onWidthChange(clampSessionPanelWidth(current + step))
  }
  const handle = (
    <div role="separator" aria-orientation="vertical" aria-label={t('sessionPanel.resize')} tabIndex={0}
      aria-valuenow={current} aria-valuemin={280} aria-valuemax={480}
      data-session-panel-resize onPointerDown={startResize} onKeyDown={resizeByKey}
      className="absolute inset-y-0 -left-1.5 z-10 w-1.5 cursor-col-resize rounded bg-transparent transition hover:bg-fw-accent/40 focus:outline-none focus-visible:bg-fw-accent/40" />
  )
  if (mode === 'overlay' && box) return createPortal(
    <div ref={panelRef} data-session-panel-frame="overlay" className="fixed z-40 rounded-[10px] shadow-2xl"
      style={{ top: box.top, left: box.right - current, width: current, height: box.height }}>
      {handle}<AfterNavigateContext.Provider value={afterNavigate}>{children}</AfterNavigateContext.Provider>
    </div>, document.body)
  return (
    <div ref={panelRef} data-session-panel-frame="docked" className="relative h-full shrink-0" style={{ width: current, marginLeft: SESSION_PANEL_GAP }}>
      {handle}<AfterNavigateContext.Provider value={afterNavigate}>{children}</AfterNavigateContext.Provider>
    </div>
  )
}
