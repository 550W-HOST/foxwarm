import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { AlarmClock, ChevronRight, CircleStop, LoaderCircle, MoreHorizontal, Pause, Play, Trash2, Repeat } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { formatAge } from '../i18n/format'
import type { TimerRow } from '../systemTimers'
import { deviceTimeZone, useWebUiMode } from '../webUiMode'
import { reminderSchedule, reminderText, setReminderPaused, deleteReminder } from '../simpleReminders'
import { stopBackgroundWork, type BackgroundItem } from '../simpleBackground'
import { progressCardName } from './ProgressCards'

const SECTIONS_KEY = 'foxwarm_simple_sidebar_sections_v1'
type SectionId = 'background' | 'reminders'

function loadCollapsed(): Partial<Record<SectionId, boolean>> {
  try { return JSON.parse(localStorage.getItem(SECTIONS_KEY) || '{}') || {} } catch { return {} }
}

/** A sidebar section whose heading folds it; the choice is kept in this browser. */
export function SidebarSection({ id, title, count, children, action }: { id: SectionId; title: string; count?: number; children: ReactNode; action?: ReactNode }) {
  const [collapsed, setCollapsed] = useState(() => loadCollapsed()[id] === true)
  const bodyId = useId()
  const toggle = () => setCollapsed(value => {
    const next = !value
    try { localStorage.setItem(SECTIONS_KEY, JSON.stringify({ ...loadCollapsed(), [id]: next })) } catch { /* storage unavailable */ }
    return next
  })
  return (
    <section data-simple-sidebar-section={id} className="px-2 pb-2">
      <div className="group flex items-center">
        <button type="button" onClick={toggle} aria-expanded={!collapsed} aria-controls={bodyId}
          className="flex min-w-0 flex-1 items-center gap-1 rounded px-2 py-1 text-left text-xs font-medium text-fw-text-muted hover:text-fw-text-strong">
          <ChevronRight className={`h-3 w-3 shrink-0 transition-transform ${collapsed ? '' : 'rotate-90'}`} aria-hidden="true" />
          <span className="truncate">{title}</span>
          {!!count && <span className="ml-0.5 rounded-full bg-fw-neutral-surface px-1.5 text-[11px] tabular-nums text-fw-text dark:bg-fw-surface-raised">{count}</span>}
        </button>
        {action}
      </div>
      {!collapsed && <div id={bodyId}>{children}</div>}
    </section>
  )
}

const rowClass = 'group/row relative flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-fw-text hover:bg-fw-hover'

/** Running and waiting work under the topics; a row opens its view, the stop button stops it. Not shown while nothing runs. */
export function BackgroundWorkSection({ items, onOpen, touch, now = Date.now() }: { items: readonly BackgroundItem[]; onOpen: (item: BackgroundItem) => void; touch: boolean; now?: number }) {
  const { t } = useI18n()
  const [stopping, setStopping] = useState<Record<string, boolean>>({})
  const [failed, setFailed] = useState<string | null>(null)
  const untitled = t('simple.background.untitled')
  const stop = async (item: BackgroundItem) => {
    setFailed(null)
    setStopping(current => ({ ...current, [item.session.id]: true }))
    try { await stopBackgroundWork(item.session.id) }
    catch { setFailed(item.session.id); setStopping(current => ({ ...current, [item.session.id]: false })) }
  }
  return (
    <SidebarSection id="background" title={t('simple.sidebar.background')} count={items.length}>
      <ul data-simple-background-list className="flex flex-col gap-0.5">
          {items.map(item => {
            const name = progressCardName(item.session, untitled)
            const since = item.session.busyStartedAt ?? item.session.lastMessageTime
            const busy = stopping[item.session.id]
            return (
              <li key={item.session.id} className={rowClass}>
                <button type="button" data-simple-background-item={item.session.id} onClick={() => onOpen(item)} className="flex min-w-0 flex-1 items-start gap-2 text-left">
                  {item.state === 'waiting'
                    ? <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-fw-warning" aria-hidden="true" />
                    : <LoaderCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-fw-accent motion-safe:animate-spin" aria-hidden="true" />}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{name}</span>
                    <span className="block truncate text-xs text-fw-text-muted">
                      {busy ? t('simple.sidebar.stopping') : item.state === 'waiting' ? <span className="text-fw-warning">{t('simple.menu.mark.waiting')}</span> : since && now - since >= 60_000 ? t('simple.sidebar.runningFor', { time: formatAge(since, now) }) : t('simple.background.state.running')}
                      {' · '}{item.topicName?.trim() || t('simple.header.untitled')}
                    </span>
                  </span>
                </button>
                <button type="button" data-simple-background-stop={item.session.id} disabled={busy} onClick={() => void stop(item)}
                  aria-label={t('simple.sidebar.stopNamed', { name })} title={t('simple.sidebar.stop')}
                  className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-fw-text-muted hover:bg-fw-surface hover:text-fw-danger disabled:opacity-40 ${touch ? '' : 'opacity-0 focus-visible:opacity-100 group-hover/row:opacity-100'}`}>
                  <CircleStop className="h-4 w-4" aria-hidden="true" />
                </button>
              </li>
            )
          })}
      </ul>
      {failed && <p role="alert" className="px-2 text-xs text-fw-danger">{t('simple.sidebar.stopFailed')}</p>}
    </SidebarSection>
  )
}

function ReminderMenu({ timer, onOpenTopic, onClose }: { timer: TimerRow; onOpenTopic?: () => void; onClose: () => void }) {
  const { t } = useI18n()
  const ref = useRef<HTMLDivElement | null>(null)
  const [error, setError] = useState(false)
  useEffect(() => {
    const away = (event: MouseEvent) => { if (!ref.current?.contains(event.target as Node)) onClose() }
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose() }
    document.addEventListener('mousedown', away)
    document.addEventListener('keydown', key)
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', key) }
  }, [onClose])
  const item = 'flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm text-fw-text hover:bg-fw-hover'
  const run = async (work: () => Promise<void>) => { setError(false); try { await work(); onClose() } catch { setError(true) } }
  return (
    <div ref={ref} role="menu" data-simple-reminder-menu className="absolute right-1 top-full z-30 mt-1 w-44 rounded-lg border border-fw-border bg-fw-surface p-1 shadow-lg">
      <button type="button" role="menuitem" className={item} onClick={() => void run(() => setReminderPaused(timer, !timer.paused))}>
        {timer.paused ? <Play className="h-4 w-4 text-fw-text-muted" aria-hidden="true" /> : <Pause className="h-4 w-4 text-fw-text-muted" aria-hidden="true" />}
        {timer.paused ? t('simple.reminders.resume') : t('simple.reminders.pause')}
      </button>
      {onOpenTopic && <button type="button" role="menuitem" className={item} onClick={() => { onClose(); onOpenTopic() }}>
        <ChevronRight className="h-4 w-4 text-fw-text-muted" aria-hidden="true" />{t('simple.reminders.openTopic')}
      </button>}
      <button type="button" role="menuitem" className={`${item} text-fw-danger`} onClick={() => {
        if (window.confirm(t('simple.reminders.deleteConfirm', { name: reminderText(timer) }))) void run(() => deleteReminder(timer))
      }}>
        <Trash2 className="h-4 w-4" aria-hidden="true" />{t('simple.reminders.delete')}
      </button>
      {error && <p role="alert" className="px-2 pb-1 text-xs text-fw-danger">{t('simple.reminders.failed')}</p>}
    </div>
  )
}

/** Reminders shown before the rest fold into an "All N" row. */
export const REMINDERS_SHOWN = 3

/**
 * The topics' reminders, soonest first: what, when; pause, resume and delete from each row's menu.
 * The first three show until the user asks for all of them.
 */
export function RemindersSection({ rows, loaded, error, touch, topicIds, onOpenTopic, now = Date.now() }: {
  rows: readonly TimerRow[]; loaded: boolean; error: string; touch: boolean
  /** Topics the sidebar knows, so a reminder of one of them can open it. */
  topicIds: ReadonlySet<string>
  onOpenTopic: (topicId: string) => void
  now?: number
}) {
  const { t } = useI18n()
  const [menu, setMenu] = useState<string | null>(null)
  const [all, setAll] = useState(false)
  const shown = all ? rows : rows.slice(0, REMINDERS_SHOWN)
  // Times are those of the space's zone; say which when this browser is elsewhere.
  const { timeZone: spaceZone } = useWebUiMode()
  const zone = rows.find(timer => timer.timeZone)?.timeZone ?? spaceZone
  const otherZone = zone && zone !== deviceTimeZone() ? zone : null
  return (
    <SidebarSection id="reminders" title={t('simple.sidebar.reminders')} count={rows.length}>
      {otherZone && rows.length > 0 && <p data-simple-reminders-zone className="px-2 pb-1 text-[11px] text-fw-text-muted">{t('systemTimers.timeZone', { zone: otherZone })}</p>}
      {!loaded ? <p className="px-2 py-1 text-xs text-fw-text-muted">{t('common.loading')}</p>
        : error && rows.length === 0 ? <p className="px-2 py-1 text-xs text-fw-danger">{t('simple.reminders.loadFailed')}</p>
          : rows.length === 0 ? <p data-simple-reminders-empty className="px-2 py-1 text-xs leading-5 text-fw-text-muted">{t('simple.sidebar.remindersEmpty')}</p> : (
            <ul data-simple-reminders className="flex flex-col gap-0.5">
              {shown.map(timer => {
                const schedule = reminderSchedule(timer, now)
                const text = reminderText(timer)
                return (
                  <li key={timer.id} className={`${rowClass} items-start`}>
                    {timer.mode === 'cron'
                      ? <Repeat className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${schedule.paused ? 'text-fw-text-muted' : 'text-fw-accent'}`} aria-hidden="true" />
                      : <AlarmClock className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${schedule.paused ? 'text-fw-text-muted' : 'text-fw-accent'}`} aria-hidden="true" />}
                    <span className={`min-w-0 flex-1 ${schedule.paused ? 'text-fw-text-muted' : ''}`} title={timer.message || text}>
                      <span data-simple-reminder={timer.id} className="block truncate">{text}</span>
                      <span className="block truncate text-xs text-fw-text-muted">{schedule.text}</span>
                    </span>
                    <button type="button" data-simple-reminder-actions={timer.id} aria-label={t('simple.reminders.actions', { name: text })} aria-haspopup="menu" aria-expanded={menu === timer.id}
                      onClick={() => setMenu(value => value === timer.id ? null : timer.id)}
                      className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-fw-text-muted hover:bg-fw-surface hover:text-fw-text-strong ${touch || menu === timer.id ? '' : 'opacity-0 focus-visible:opacity-100 group-hover/row:opacity-100'}`}>
                      <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
                    </button>
                    {menu === timer.id && <ReminderMenu timer={timer} onClose={() => setMenu(null)} onOpenTopic={topicIds.has(timer.sessionId) ? () => onOpenTopic(timer.sessionId) : undefined} />}
                  </li>
                )
              })}
              {shown.length < rows.length && <li>
                <button type="button" data-simple-reminders-all onClick={() => setAll(true)} className="w-full rounded-md px-2 py-1 text-left text-xs text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong">
                  {t('simple.sidebar.remindersAll', { count: rows.length })}
                </button>
              </li>}
            </ul>
          )}
    </SidebarSection>
  )
}
