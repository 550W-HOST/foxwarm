// Sharing a computer's windows with desktop tools: the section in a Node's details, and the window
// picker it shares with an agent's request in Chat (DesktopAccessRequest.tsx).
import { useId, useState, type ReactNode } from 'react'
import { AppWindow, Check, Layers, RefreshCw } from 'lucide-react'
import { groupDesktopWindows, sharedCount, useDesktopSharing, type DesktopSharing as Sharing, type DesktopSharingFailure } from '../desktopSharing'
import { useI18n } from '../i18n/react'
import { useConfirm } from './ConfirmDialog'
import FormDialog from './FormDialog'
import SectionHeading from './SectionHeading'

/** Windows listed before the filter appears. */
const FILTER_FROM = 9
const touch = '[@media(pointer:coarse)]:min-h-11'
const ABOUT = { off: 'desktopSharing.about.off', selected: 'desktopSharing.about.selected', all: 'desktopSharing.about.all' } as const
const MODE = { off: 'desktopSharing.mode.off', selected: 'desktopSharing.mode.selected', all: 'desktopSharing.mode.all' } as const
const FAILURE = {
  unsupported: 'desktopSharing.failure.unsupported', offline: 'desktopSharing.failure.offline', forbidden: 'desktopSharing.failure.forbidden',
  window: 'desktopSharing.failure.window', changed: 'desktopSharing.failure.changed', failed: 'desktopSharing.failure.failed',
} as const satisfies Record<DesktopSharingFailure, string>

/** One window or app: what it is on the left, whether it is shared or the way to change that on the right. */
function SharingRow({ icon, title, detail, shared, action, ...data }: {
  icon: ReactNode
  title: string
  detail?: ReactNode
  shared?: boolean
  action: ReactNode
  [data: `data-${string}`]: string | undefined
}) {
  return (
    <li {...data} data-shared={shared || undefined} className="flex min-w-0 items-center gap-2.5 py-1.5">
      <span aria-hidden="true" className={`shrink-0 ${shared ? 'text-fw-accent' : 'text-fw-text-muted'}`}>{shared ? <Check size={16} strokeWidth={2.5} /> : icon}</span>
      <span className="min-w-0 flex-1">
        <span title={title} className="line-clamp-6 break-words text-fw-control text-fw-text-strong [overflow-wrap:anywhere]">{title}</span>
        {detail ? <span className="block text-fw-small text-fw-text-muted">{detail}</span> : null}
      </span>
      {action}
    </li>
  )
}

const RowButton = ({ label, children, busy, locked, onClick }: { label: string; children: ReactNode; busy: boolean; locked?: boolean; onClick: () => void }) => (
  // While a share or stop runs it isn't `disabled`, which would drop the keyboard focus.
  <button type="button" aria-label={label} disabled={locked} aria-disabled={busy || undefined} onClick={() => { if (!busy) onClick() }} className={`fw-button fw-button-compact shrink-0 ${touch}`}>{children}</button>
)

function RefreshButton({ sharing, locked }: { sharing: Sharing; locked?: boolean }) {
  const { t } = useI18n()
  return (
    <button type="button" aria-label={sharing.failure ? t('common.retry') : t('common.refresh')} data-tooltip disabled={sharing.loading || locked} onClick={sharing.reload}
      className={`fw-button fw-button-compact fw-button-icon fw-button-ghost shrink-0 ${touch} [@media(pointer:coarse)]:min-w-11`}>
      <RefreshCw size={14} className={sharing.loading ? 'animate-spin motion-reduce:animate-none' : ''} />
    </button>
  )
}

/**
 * The open windows of a computer that shares selected windows, by app. Each window is shared or
 * stopped with its own button at once; sharing a whole app is confirmed first. Its first line says
 * how much is shared (`hint` while nothing is), or why there is no list: `modeText` for Off and
 * Entire desktop. `locked` keeps it from changing anything, while an answer is being sent.
 */
export function DesktopWindowPicker({ sharing, hint, locked, modeText }: { sharing: Sharing; hint?: string; locked?: boolean; modeText: (mode: 'off' | 'all') => string }) {
  const { t } = useI18n()
  const { confirm, dialog } = useConfirm()
  const [filter, setFilter] = useState('')
  // Once used, the filter stays however few windows are left, so it can always be changed.
  const [filtered, setFiltered] = useState(false)
  const { status, loading, failure, notice, pending, act } = sharing
  const windows = failure ? null : sharing.windows
  const apps = new Set(status?.apps.map(app => app.id))
  const shared = new Set(status?.windows.map(window => window.id))
  const groups = windows ? groupDesktopWindows(windows, filter) : []
  const busy = pending !== null
  const shareApp = async (application: string, id: string, window: string) => {
    if (await confirm({ title: t('desktopSharing.confirmApp', { app: application }), body: t('desktopSharing.confirmAppBody'), confirmLabel: t('desktopSharing.share'), tone: 'default' })) await act(`app:${id}`, { action: 'share', window, scope: 'app' })
  }
  return (
    <div data-desktop-picker className="min-w-0">
      <div className="flex min-w-0 items-center gap-2">
        {windows && (filtered || windows.length >= FILTER_FROM)
          ? <input type="search" value={filter} onChange={event => { setFilter(event.target.value); setFiltered(true) }} onKeyDown={event => { if (event.key === 'Enter') event.preventDefault() }}
              aria-label={t('desktopSharing.filter')} placeholder={t('desktopSharing.filter')} className={`fw-field min-w-0 flex-1 ${touch}`} />
          : failure ? <p role="alert" data-desktop-failure={failure} className="min-w-0 flex-1 text-fw-control text-fw-danger">{t(failure === 'failed' ? 'desktopSharing.failure.load' : FAILURE[failure])}</p>
          : !status ? <p role="status" className="min-w-0 flex-1 text-fw-control text-fw-text-muted">{t('desktopSharing.loadingWindows')}</p>
          : status.mode !== 'selected' ? <p data-desktop-mode={status.mode} className="min-w-0 flex-1 text-fw-control text-fw-text">{modeText(status.mode)}</p>
          : <p className="min-w-0 flex-1 text-fw-small text-fw-text-muted">{sharedCount(status) ? t('desktopSharing.count', { count: sharedCount(status) }) : hint ?? t('desktopSharing.nothingShared')}</p>}
        <RefreshButton sharing={sharing} locked={locked} />
      </div>
      {notice ? <p role="alert" data-desktop-notice={notice} className="my-1 text-fw-control text-fw-warning">{t(FAILURE[notice])}</p> : null}
      {!windows ? loading && !failure && status?.mode === 'selected' ? <p role="status" className="py-2 text-fw-control text-fw-text-muted">{t('desktopSharing.loadingWindows')}</p> : null
        : !windows.length ? <p data-desktop-empty className="py-2 text-fw-control text-fw-text-muted">{t('desktopSharing.noWindows')}</p>
        : !groups.length ? <p className="py-2 text-fw-control text-fw-text-muted">{t('desktopSharing.noMatch')}</p>
        : groups.map(group => {
          const appShared = !!group.app && apps.has(group.app.id)
          return (
            <section key={group.key} data-desktop-app={group.application} aria-label={group.application} className="mt-2 rounded-fw-md border border-fw-border px-2.5 pb-1 pt-2">
              <h4 className="truncate text-fw-small font-semibold text-fw-text-muted" title={group.application}>{group.application}</h4>
              <ul className="divide-y divide-fw-border-muted">
                {group.windows.map(window => {
                  const title = window.title.trim() || t('desktopSharing.untitled')
                  const own = shared.has(window.id)
                  return <SharingRow key={window.id} data-desktop-window={window.id} icon={<AppWindow size={16} />} title={title} shared={own || appShared}
                    detail={[appShared ? t('desktopSharing.sharedWithApp') : own ? t('desktopSharing.sharedMark') : '', window.minimized ? t('desktopSharing.minimized') : ''].filter(Boolean).join(' · ')}
                    action={appShared ? null : own
                      ? <RowButton label={t('desktopSharing.stopWindow', { title })} busy={busy} locked={locked} onClick={() => void act(window.id, { action: 'stop', scope: 'window', id: window.id })}>{t('desktopSharing.stop')}</RowButton>
                      : <RowButton label={t('desktopSharing.shareWindow', { title })} busy={busy} locked={locked} onClick={() => void act(window.id, { action: 'share', window: window.id, scope: 'window' })}>{t('desktopSharing.share')}</RowButton>} />
                })}
                {group.app ? <SharingRow data-desktop-all={group.app.id} icon={<Layers size={16} />} title={t('desktopSharing.allWindows', { app: group.application })} shared={appShared}
                  detail={appShared ? t('desktopSharing.appScope') : undefined}
                  action={appShared
                    ? <RowButton label={t('desktopSharing.stopApp', { app: group.application })} busy={busy} locked={locked} onClick={() => void act(`app:${group.app!.id}`, { action: 'stop', scope: 'app', id: group.app!.id })}>{t('desktopSharing.stop')}</RowButton>
                    : <RowButton label={t('desktopSharing.shareApp', { app: group.application })} busy={busy} locked={locked} onClick={() => void shareApp(group.application, group.app!.id, group.app!.window)}>{t('desktopSharing.shareMore')}</RowButton>} /> : null}
              </ul>
            </section>
          )
        })}
      {dialog}
    </div>
  )
}

/** Desktop control in a Node's details: the setting (changed only on that computer) and what is shared. */
export default function DesktopSharing({ nodeId, nodeName, online, supported }: { nodeId: string; nodeName: string; online: boolean; supported: boolean }) {
  const { t } = useI18n()
  const headingId = useId()
  const [picking, setPicking] = useState(false)
  const sharing = useDesktopSharing(nodeId, { enabled: online && supported, listWindows: picking })
  const { status, failure, notice, pending, act } = sharing
  const problem: DesktopSharingFailure | null = !supported ? 'unsupported' : !online ? 'offline' : failure
  if (problem === 'forbidden') return null
  const count = sharedCount(status)
  return (
    <section aria-labelledby={headingId} data-desktop-sharing={status?.mode ?? ''} className="mt-2 min-w-0 max-w-2xl text-fw-control">
      <SectionHeading id={headingId} level="inspector" title={t('desktopSharing.title')} className="!items-center" action={supported && online ? <RefreshButton sharing={sharing} /> : null} />
      {problem ? <p role={problem === 'failed' ? 'alert' : undefined} data-desktop-failure={problem} className={problem === 'failed' ? 'text-fw-danger' : 'text-fw-text-muted'}>{t(problem === 'failed' ? 'desktopSharing.failure.load' : FAILURE[problem])}</p>
        : !status ? <p role="status" className="text-fw-text-muted">{t('common.loading')}</p>
        : <>
          <p data-desktop-mode={status.mode} className="font-medium text-fw-text-strong">{t(MODE[status.mode])}</p>
          <p className="text-fw-small text-fw-text-muted">{t(ABOUT[status.mode])}</p>
          <p className="text-fw-small text-fw-text-muted">{t('desktopSharing.change')}</p>
          {status.mode === 'selected' || count ? <>
            <div className="mt-3 flex min-w-0 items-center justify-between gap-2">
              <h4 className="text-fw-small font-semibold text-fw-text-muted">{t('desktopSharing.shared')}</h4>
              {status.mode === 'selected' ? <button type="button" data-desktop-pick onClick={() => setPicking(true)} className={`fw-button fw-button-compact ${touch}`}>{t('desktopSharing.shareMore')}</button> : null}
            </div>
            {status.mode !== 'selected' ? <p className="text-fw-small text-fw-text-muted">{t('desktopSharing.sharedKept')}</p> : null}
            {notice && !picking ? <p role="alert" data-desktop-notice={notice} className="my-1 text-fw-warning">{t(FAILURE[notice])}</p> : null}
            {count ? <ul className="divide-y divide-fw-border-muted" data-desktop-shared>
              {status.apps.map(app => <SharingRow key={`app:${app.id}`} data-desktop-all={app.id} icon={<Layers size={16} />} title={t('desktopSharing.allWindows', { app: app.name })} detail={t('desktopSharing.appScope')}
                action={<RowButton label={t('desktopSharing.stopApp', { app: app.name })} busy={pending !== null} onClick={() => void act(`app:${app.id}`, { action: 'stop', scope: 'app', id: app.id })}>{t('desktopSharing.stop')}</RowButton>} />)}
              {status.windows.map(window => {
                const title = window.title.trim() || t('desktopSharing.untitled')
                return <SharingRow key={window.id} data-desktop-window={window.id} icon={<AppWindow size={16} />} title={title} detail={window.application}
                  action={<RowButton label={t('desktopSharing.stopWindow', { title })} busy={pending !== null} onClick={() => void act(window.id, { action: 'stop', scope: 'window', id: window.id })}>{t('desktopSharing.stop')}</RowButton>} />
              })}
            </ul> : <p data-desktop-empty className="text-fw-text-muted">{t('desktopSharing.nothingShared')}</p>}
          </> : null}
          {status.mode === 'selected' ? <p className="mt-2 text-fw-small text-fw-text-muted">{t('desktopSharing.limit')}</p> : null}
        </>}
      {picking ? (
        <FormDialog data-desktop-picker-dialog title={t('desktopSharing.picker', { node: nodeName })} submitLabel={t('desktopSharing.done')} hideCancel onSubmit={() => setPicking(false)} onClose={() => setPicking(false)}>
          <div className="-mr-2 max-h-[min(60dvh,34rem)] overflow-y-auto overscroll-contain pr-2">
            <DesktopWindowPicker sharing={problem ? { ...sharing, failure: problem } : sharing} modeText={mode => `${t(MODE[mode])} · ${t(ABOUT[mode])}`} />
          </div>
        </FormDialog>
      ) : null}
    </section>
  )
}
