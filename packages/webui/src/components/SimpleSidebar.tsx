import { isMember } from '../memberAccess'
import { useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { AlarmClock, LoaderCircle, PanelLeftClose, PanelLeftOpen, Search, SquarePen, X } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { workbenchShortcutLabel } from '../workbenchShortcuts'
import type { TopicActivityRow, TopicMark } from '../topicActivity'
import type { BackgroundItem } from '../simpleBackground'
import type { TimerRow } from '../systemTimers'
import { BackgroundWorkSection, RemindersSection } from './SimpleSidebarSections'
import { FoxwarmMark } from './FoxwarmMark'
import { groupTopics } from '../simpleTopic'

const MARKS = {
  running: { key: 'simple.menu.mark.running', tone: 'text-fw-text-muted' },
  waiting: { key: 'simple.menu.mark.waiting', tone: 'text-fw-warning' },
  new: { key: 'simple.menu.mark.new', tone: 'text-fw-accent' },
} as const

function TopicMarkLabel({ mark }: { mark: TopicMark }) {
  const { t } = useI18n()
  const { key, tone } = MARKS[mark]
  return (
    <span data-simple-topic-mark={mark} className={`inline-flex shrink-0 items-center gap-1 text-xs ${tone}`}>
      {mark === 'running'
        ? <LoaderCircle className="h-3 w-3 motion-safe:animate-spin" aria-hidden="true" />
        : <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />}
      {t(key)}
    </span>
  )
}

const GROUP_KEYS = { today: 'simple.sidebar.today', yesterday: 'simple.sidebar.yesterday', earlier: 'simple.sidebar.earlier' } as const

/**
 * Phone: the sidebar as a drawer from the left over the dimmed page. A tap on the page, its ×,
 * Back or a leftward drag closes it; the drag follows the finger. Vertical scrolling stays the
 * browser's, which cancels a drag that turns vertical. `pan-y` goes on every descendant: a touch
 * takes the touch-action only up to its nearest scroll container, the topic list.
 */
export function SimpleDrawer({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const { t } = useI18n()
  const panelRef = useRef<HTMLDivElement | null>(null)
  const drag = useRef<{ id: number; x: number; y: number; dx: number; active: boolean } | null>(null)
  const dragged = useRef(false)
  const [offset, setOffset] = useState(0)
  const down = (event: ReactPointerEvent) => {
    if (event.pointerType === 'mouse') return
    dragged.current = false
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, dx: 0, active: false }
  }
  const move = (event: ReactPointerEvent) => {
    const current = drag.current
    if (!current || current.id !== event.pointerId) return
    const dx = event.clientX - current.x
    const dy = event.clientY - current.y
    if (!current.active) {
      if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) { drag.current = null; return }
      if (dx > -10 || Math.abs(dx) < Math.abs(dy) * 1.5) return
      current.active = true
      dragged.current = true
      panelRef.current?.setPointerCapture(event.pointerId)
    }
    current.dx = Math.min(0, dx)
    setOffset(current.dx)
  }
  const end = () => {
    const current = drag.current
    drag.current = null
    if (!current?.active) return
    const width = panelRef.current?.offsetWidth ?? 320
    if (-current.dx > Math.min(80, width / 3)) onClose()
    else setOffset(0)
  }
  return (
    <div data-simple-drawer className="fixed inset-0 z-40 flex">
      <div ref={panelRef} className="flex h-full touch-pan-y [&_*]:touch-pan-y" style={{ transform: offset ? `translateX(${offset}px)` : undefined }}
        onPointerDown={down} onPointerMove={move} onPointerUp={end} onPointerCancel={end}
        onClickCapture={event => { if (dragged.current) { dragged.current = false; event.preventDefault(); event.stopPropagation() } }}>
        {children}
      </div>
      <button type="button" data-simple-drawer-scrim aria-label={t('common.close')} onClick={onClose} className="min-w-0 flex-1 bg-black/30"
        style={offset ? { opacity: Math.max(0, 1 + offset / 320) } : undefined} />
    </div>
  )
}

export interface SimpleSidebarProps {
  variant: 'panel' | 'rail' | 'drawer'
  instanceName: string
  topics: readonly TopicActivityRow[]
  topicsLoaded: boolean
  currentTopicId: string | null
  topicMarks: Readonly<Record<string, TopicMark>>
  attention: number
  background: readonly BackgroundItem[]
  reminders: { rows: readonly TimerRow[]; loaded: boolean; error: string }
  newTopicDisabled?: boolean
  onNewTopic: () => void
  onOpenSearch: () => void
  onOpenTopic: (topicId: string) => void
  onOpenBackground: (item: BackgroundItem) => void
  /** Desktop: collapse to the rail or expand from it. Drawer: close. */
  onToggle: () => void
  account: ReactNode
  touch: boolean
  now?: number
}

/**
 * Simple mode's left sidebar: New topic and Search on top, then Background work (while something
 * runs), Reminders and the topics by day, and the account card at the foot. On a desktop it
 * collapses to a rail; on a phone it is a drawer from the left.
 */
export default function SimpleSidebar(props: SimpleSidebarProps) {
  const { variant, instanceName, topics, topicsLoaded, currentTopicId, topicMarks, attention, background, reminders, newTopicDisabled, onNewTopic, onOpenSearch, onOpenTopic, onOpenBackground, onToggle, account, touch, now = Date.now() } = props
  const { t } = useI18n()
  const groups = useMemo(() => groupTopics(topics, now, currentTopicId), [topics, now, currentTopicId])
  const topicIds = useMemo(() => new Set(topics.map(topic => topic.id)), [topics])
  const brandName = instanceName.trim() || 'Foxwarm'

  if (variant === 'rail') {
    const rail = 'relative inline-flex h-9 w-9 items-center justify-center rounded-lg text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong'
    const running = background.filter(item => item.state === 'running').length
    const waiting = background.length - running
    return (
      <nav data-simple-sidebar="rail" aria-label={t('simple.sidebar.label')} className="flex h-full w-14 shrink-0 flex-col items-center gap-1 border-r border-fw-border bg-fw-sidebar-surface py-3" data-frame-row="column">
        <button type="button" data-simple-sidebar-toggle onClick={onToggle} className={rail} aria-label={t('sidebar.expand')} title={t('sidebar.expandShortcut', { shortcut: workbenchShortcutLabel('toggle-sidebar') })}>
          <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />
          {attention > 0 && <span data-simple-attention aria-hidden="true" className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-fw-accent ring-2 ring-fw-sidebar-surface" />}
        </button>
        <button type="button" data-simple-new-topic disabled={newTopicDisabled} onClick={onNewTopic} className={`${rail} disabled:opacity-50`} aria-label={t('simple.header.newTopic')} title={t('simple.header.newTopic')}>
          <SquarePen className="h-4 w-4" aria-hidden="true" />
        </button>
        <button type="button" data-simple-search onClick={onOpenSearch} className={rail} aria-label={t('globalSearch.field')} title={t('globalSearch.fieldTitle', { shortcut: workbenchShortcutLabel('open-search') })}>
          <Search className="h-4 w-4" aria-hidden="true" />
        </button>
        <div className="my-1 h-px w-6 bg-fw-border" aria-hidden="true" />
        {background.length > 0 && <button type="button" data-simple-rail-background onClick={onToggle} className={rail} aria-label={t('simple.sidebar.backgroundCount', { count: background.length })} title={t('simple.sidebar.backgroundCount', { count: background.length })}>
          <LoaderCircle className={`h-4 w-4 ${running ? 'text-fw-accent motion-safe:animate-spin' : ''}`} aria-hidden="true" />
          <span className={`absolute -right-0.5 -top-0.5 min-w-4 rounded-full px-1 text-[10px] font-semibold leading-4 text-fw-accent-text ${waiting ? 'bg-fw-warning' : 'bg-fw-accent'}`}>{background.length}</span>
        </button>}
        {!isMember() && (
          <button type="button" data-simple-rail-reminders onClick={onToggle} className={rail} aria-label={t('simple.sidebar.remindersCount', { count: reminders.rows.length })} title={t('simple.sidebar.remindersCount', { count: reminders.rows.length })}>
            <AlarmClock className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
        <div className="flex-1" />
        {account}
      </nav>
    )
  }

  const drawer = variant === 'drawer'
  return (
    <nav data-simple-sidebar={variant} aria-label={t('simple.sidebar.label')}
      className={`flex h-full min-h-0 shrink-0 flex-col bg-fw-sidebar-surface ${drawer ? 'w-[min(20rem,86vw)] shadow-2xl' : 'w-[18rem] border-r border-fw-border'}`} data-frame-row="column">
      <div className="flex shrink-0 items-center gap-2 px-3 pb-2 pt-3" data-frame-drag>
        <FoxwarmMark className="h-6 w-6 shrink-0" />
        <span className="min-w-0 flex-1 truncate text-[15px] font-semibold text-fw-text-strong">{brandName}</span>
        <button type="button" data-simple-sidebar-toggle onClick={onToggle}
          aria-label={drawer ? t('common.close') : t('sidebar.collapse')} title={drawer ? t('common.close') : t('sidebar.collapseShortcut', { shortcut: workbenchShortcutLabel('toggle-sidebar') })}
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong">
          {drawer ? <X className="h-4 w-4" aria-hidden="true" /> : <PanelLeftClose className="h-4 w-4" aria-hidden="true" />}
        </button>
      </div>
      <div className="flex shrink-0 flex-col gap-1.5 px-3 pb-3">
        <button type="button" data-simple-new-topic disabled={newTopicDisabled} onClick={onNewTopic}
          className="inline-flex h-9 w-full items-center gap-2 rounded-lg border border-fw-border bg-fw-surface px-3 text-sm font-medium text-fw-text-strong hover:bg-fw-hover disabled:opacity-50">
          <SquarePen className="h-4 w-4" aria-hidden="true" />{t('simple.header.newTopic')}
        </button>
        <button type="button" data-simple-search onClick={onOpenSearch} title={t('globalSearch.fieldTitle', { shortcut: workbenchShortcutLabel('open-search') })}
          className="inline-flex h-9 w-full items-center gap-2 rounded-lg bg-fw-surface-sunken px-3 text-sm text-fw-text-muted hover:bg-fw-hover dark:bg-fw-surface">
          <Search className="h-4 w-4" aria-hidden="true" /><span className="flex-1 text-left">{t('globalSearch.field')}</span>
          {!touch && <kbd className="font-sans text-[11px] text-fw-text-muted">{workbenchShortcutLabel('open-search')}</kbd>}
        </button>
      </div>
      <div data-simple-sidebar-scroll className="min-h-0 flex-1 overflow-y-auto border-t border-fw-border pt-2">
        {background.length > 0 && <BackgroundWorkSection items={background} onOpen={onOpenBackground} touch={touch} now={now} />}
        {!isMember() && (
          <RemindersSection rows={reminders.rows} loaded={reminders.loaded} error={reminders.error} touch={touch} topicIds={topicIds} onOpenTopic={onOpenTopic} now={now} />
        )}
        <div data-simple-topics className="px-2 pb-3">
          <div className="px-2 py-1 text-xs font-medium text-fw-text-muted">{t('simple.menu.topics')}</div>
          {!topicsLoaded ? <p className="px-2 py-1 text-xs text-fw-text-muted">{t('common.loading')}</p>
            : groups.length === 0 ? <p className="px-2 py-1 text-xs text-fw-text-muted">{t('simple.menu.noTopics')}</p>
              : groups.map(({ group, topics: rows }) => (
                <div key={group} data-simple-topic-group={group} className="mt-1">
                  <div className="px-2 pb-0.5 pt-1.5 text-[11px] text-fw-text-muted">{t(GROUP_KEYS[group])}</div>
                  <ul className="flex flex-col gap-0.5">
                    {rows.map(topic => {
                      const mark = topicMarks[topic.id]
                      const current = topic.id === currentTopicId
                      return (
                        <li key={topic.id}>
                          <button type="button" data-simple-topic={topic.id} aria-current={current ? 'page' : undefined} onClick={() => onOpenTopic(topic.id)}
                            className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-fw-hover ${current ? 'bg-fw-selected text-fw-text-strong' : 'text-fw-text'}`}>
                            <span className={`min-w-0 flex-1 truncate ${mark === 'new' ? 'font-semibold text-fw-text-strong' : ''}`}>{topic.displayName?.trim() || t('simple.header.untitled')}</span>
                            {mark && !current && <TopicMarkLabel mark={mark} />}
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              ))}
        </div>
      </div>
      <div className="shrink-0 border-t border-fw-border p-2">{account}</div>
    </nav>
  )
}
