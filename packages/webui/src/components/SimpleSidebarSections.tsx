import { useId, useState, type ReactNode } from 'react'
import { AlarmClock, ChevronRight, LoaderCircle, MoreHorizontal, Pause, Play, Trash2, Repeat, Square } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { formatAge } from '../i18n/format'
import type { TimerRow } from '../systemTimers'
import { deviceTimeZone, useWebUiMode } from '../webUiMode'
import { useTimeZoneName } from '../timeZoneNames'
import { reminderSchedule, reminderText, setReminderPaused, deleteReminder } from '../simpleReminders'
import { useWorkStop, type BackgroundItem } from '../simpleBackground'
import { progressCardName } from './ProgressCards'
import ContextMenu, { type ContextMenuEntry } from './ContextMenu'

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
  return (
    <SidebarSection id="background" title={t('simple.sidebar.background')} count={items.length}>
      <ul data-simple-background-list className="flex flex-col gap-0.5">
        {items.map(item => <BackgroundRow key={item.session.id} item={item} onOpen={onOpen} touch={touch} now={now} />)}
      </ul>
    </SidebarSection>
  )
}

/** One piece of work; Stop only while it runs (not while it only waits for an answer), shared with its view. */
function BackgroundRow({ item, onOpen, touch, now }: { item: BackgroundItem; onOpen: (item: BackgroundItem) => void; touch: boolean; now: number }) {
  const { t } = useI18n()
  const { available, stopping, failed, stop } = useWorkStop(item.session)
  const name = progressCardName(item.session, t('simple.background.untitled'))
  const since = item.session.busyStartedAt ?? item.session.lastMessageTime
  return (
    <li className="flex flex-col">
      <div className={rowClass}>
        <button type="button" data-simple-background-item={item.session.id} onClick={() => onOpen(item)} className="flex min-w-0 flex-1 items-start gap-2 text-left">
          {/* One icon column for every state, so the names line up. */}
          <span className="mt-0.5 inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center" aria-hidden="true">
            {item.state === 'waiting'
              ? <span className="h-2 w-2 rounded-full bg-fw-warning" />
              : <LoaderCircle className="h-3.5 w-3.5 text-fw-accent motion-safe:animate-spin" />}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate">{name}</span>
            <span data-simple-background-state className="block truncate text-xs text-fw-text-muted">
              {stopping ? t('simple.sidebar.stopping') : item.state === 'waiting' ? <span className="text-fw-warning">{t('simple.menu.mark.waiting')}</span> : since && now - since >= 60_000 ? t('simple.sidebar.runningFor', { time: formatAge(since, now) }) : t('simple.background.state.running')}
              {' · '}{item.topicName?.trim() || t('simple.header.untitled')}
            </span>
          </span>
        </button>
        {available && <button type="button" data-simple-background-stop={item.session.id} disabled={stopping} onClick={stop}
          aria-label={t('simple.sidebar.stop')} title={t('simple.sidebar.stop')}
          className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-fw-text-muted hover:bg-fw-surface hover:text-fw-danger disabled:opacity-40 ${touch ? '' : 'opacity-0 focus-visible:opacity-100 group-hover/row:opacity-100'}`}>
          <Square className="h-3 w-3 fill-current" aria-hidden="true" />
        </button>}
      </div>
      {failed && <p role="alert" className="px-2 pb-1 text-xs text-fw-danger">{t('simple.sidebar.stopFailed')}</p>}
    </li>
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
  const [menu, setMenu] = useState<{ id: string; trigger: HTMLButtonElement } | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [all, setAll] = useState(false)
  const shown = all ? rows : rows.slice(0, REMINDERS_SHOWN)
  // Times are those of the space's zone; say which when this browser is elsewhere.
  const { timeZone: spaceZone } = useWebUiMode()
  const zone = rows.find(timer => timer.timeZone)?.timeZone ?? spaceZone
  const otherZone = zone && zone !== deviceTimeZone() ? zone : null
  const zoneName = useTimeZoneName(otherZone ?? undefined)
  return (
    <SidebarSection id="reminders" title={t('simple.sidebar.reminders')} count={rows.length}>
      {otherZone && rows.length > 0 && <p data-simple-reminders-zone title={otherZone} className="px-2 pb-1 text-[11px] text-fw-text-muted">{t('systemTimers.timeZone', { zone: zoneName?.short ?? otherZone })}</p>}
      {!loaded ? <p className="px-2 py-1 text-xs text-fw-text-muted">{t('common.loading')}</p>
        : error && rows.length === 0 ? <p className="px-2 py-1 text-xs text-fw-danger">{t('simple.reminders.loadFailed')}</p>
          : rows.length === 0 ? <p data-simple-reminders-empty className="px-2 py-1 text-xs leading-5 text-fw-text-muted">{t('simple.sidebar.remindersEmpty')}</p> : (
            <ul data-simple-reminders className="flex flex-col gap-0.5">
              {shown.map(timer => {
                const schedule = reminderSchedule(timer, now)
                const text = reminderText(timer)
                const open = menu?.id === timer.id
                const run = (work: () => Promise<void>) => { setFailed(null); work().catch(() => setFailed(timer.id)) }
                const entries: ContextMenuEntry[] = [
                  timer.paused
                    ? { key: 'resume', icon: <Play size={15} />, label: t('simple.reminders.resume'), onSelect: () => run(() => setReminderPaused(timer, false)) }
                    : { key: 'pause', icon: <Pause size={15} />, label: t('simple.reminders.pause'), onSelect: () => run(() => setReminderPaused(timer, true)) },
                  ...(topicIds.has(timer.sessionId) ? [{ key: 'topic', icon: <ChevronRight size={15} />, label: t('simple.reminders.openTopic'), onSelect: () => onOpenTopic(timer.sessionId) }] : []),
                  { key: 'delete', icon: <Trash2 size={15} />, label: t('simple.reminders.delete'), danger: true, onSelect: () => {
                    if (window.confirm(t('simple.reminders.deleteConfirm', { name: text }))) run(() => deleteReminder(timer))
                  } },
                ]
                return (
                  <li key={timer.id} className={`${rowClass} flex-wrap items-start`}>
                    {timer.mode === 'cron'
                      ? <Repeat className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${schedule.paused ? 'text-fw-text-muted' : 'text-fw-accent'}`} aria-hidden="true" />
                      : <AlarmClock className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${schedule.paused ? 'text-fw-text-muted' : 'text-fw-accent'}`} aria-hidden="true" />}
                    <span className={`min-w-0 flex-1 ${schedule.paused ? 'text-fw-text-muted' : ''}`} title={timer.message || text}>
                      <span data-simple-reminder={timer.id} className="block truncate">{text}</span>
                      <span className="block truncate text-xs text-fw-text-muted">{schedule.text}</span>
                    </span>
                    <button type="button" data-simple-reminder-actions={timer.id} aria-label={t('simple.reminders.actions', { name: text })} aria-haspopup="menu" aria-expanded={open}
                      onClick={event => { const trigger = event.currentTarget; setMenu(open ? null : { id: timer.id, trigger }) }}
                      className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-fw-text-muted hover:bg-fw-surface hover:text-fw-text-strong ${touch || open ? '' : 'opacity-0 focus-visible:opacity-100 group-hover/row:opacity-100'}`}>
                      <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
                    </button>
                    <ContextMenu open={open} anchor={open ? menu.trigger : null} trigger={open ? menu.trigger : null} preferredPlacement="bottom-end" entries={entries}
                      onClose={() => { const trigger = menu?.trigger; setMenu(null); trigger?.focus({ preventScroll: true }) }} />
                    {failed === timer.id && <p role="alert" className="basis-full pl-5 text-xs text-fw-danger">{t('simple.reminders.failed')}</p>}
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
