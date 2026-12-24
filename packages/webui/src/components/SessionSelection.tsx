import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Archive, ArchiveRestore, Loader2 } from 'lucide-react'
import { ConfirmDialog } from './ConfirmDialog'
import { archiveSessions, previewArchive, SESSION_ARCHIVE_LIMIT } from '../sessionArchive'
import { useI18n } from '../i18n/react'

type SelectableSession = { id: string; archived?: boolean }
type ArchiveAction = 'archive' | 'unarchive'

/**
 * Picking several Sessions of the shown list. Only shown rows can be selected: a row the filters
 * hide leaves the selection, and rows loaded later start unselected.
 */
export function useSessionSelection({ rows, enabled, onChanged }: { rows: readonly SelectableSession[]; enabled: boolean; onChanged: () => void }) {
  const { t } = useI18n()
  const [active, setActive] = useState(false)
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [busy, setBusy] = useState<ArchiveAction | null>(null)
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [confirm, setConfirm] = useState<{ ids: string[]; descendants: number } | null>(null)
  // The last row picked by hand; Shift extends from it.
  const anchor = useRef<string | null>(null)

  const exit = useCallback(() => {
    setActive(false); setSelected(new Set()); setStatus(''); setError(''); setConfirm(null); anchor.current = null
  }, [])
  const enter = useCallback((id?: string) => {
    setActive(true); setStatus(''); setError(''); setSelected(new Set(id ? [id] : [])); anchor.current = id ?? null
  }, [])
  useEffect(() => { if (!enabled) exit() }, [enabled, exit])
  useEffect(() => {
    setSelected(current => {
      const shown = new Set(rows.map(row => row.id))
      const kept = [...current].filter(id => shown.has(id))
      return kept.length === current.size ? current : new Set(kept)
    })
  }, [rows])
  useEffect(() => {
    if (!active) return
    const leave = (event: KeyboardEvent) => {
      // A dialog or an open menu takes its own Escape.
      if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('dialog[open], [role="listbox"], [role="menu"]')) exit()
    }
    document.addEventListener('keydown', leave)
    return () => document.removeEventListener('keydown', leave)
  }, [active, exit])

  const toggle = (id: string, range: boolean) => {
    setStatus(''); setError('')
    const from = range && anchor.current ? rows.findIndex(row => row.id === anchor.current) : -1
    const to = rows.findIndex(row => row.id === id)
    setSelected(current => {
      const next = new Set(current)
      if (from >= 0 && to >= 0) for (const row of rows.slice(Math.min(from, to), Math.max(from, to) + 1)) next.add(row.id)
      else if (!next.delete(id)) next.add(id)
      return next
    })
    anchor.current = id
  }
  const allSelected = rows.length > 0 && selected.size === rows.length
  const toggleAll = () => { setStatus(''); setError(''); setSelected(new Set(allSelected ? [] : rows.map(row => row.id))) }

  const targets = useMemo(() => {
    const picked = rows.filter(row => selected.has(row.id))
    return { archive: picked.filter(row => !row.archived).map(row => row.id), unarchive: picked.filter(row => row.archived).map(row => row.id) }
  }, [rows, selected])

  // The archive whose descendants are being counted. It stands for the selection it was started on:
  // when that changes or the mode ends, the answer is ignored.
  const preparing = useRef<object | null>(null)
  const archiveKey = targets.archive.join('\0')
  useLayoutEffect(() => () => {
    if (!preparing.current) return
    preparing.current = null
    setBusy(null)
  }, [active, archiveKey])

  const commit = async (ids: string[], archived: boolean, includeDescendants: boolean) => {
    const { changedCount } = await archiveSessions(ids, archived, includeDescendants)
    setSelected(new Set()); anchor.current = null
    setStatus(t(archived ? 'system.sessions.select.archived' : 'system.sessions.select.unarchived', { count: changedCount }))
    onChanged()
  }
  const run = async (action: ArchiveAction) => {
    const ids = targets[action]
    setBusy(action); setStatus(''); setError('')
    if (action === 'archive') {
      const request = preparing.current = {}
      let descendants = 0
      let failure: unknown
      try { descendants = await previewArchive(ids) } catch (cause) { failure = cause }
      if (preparing.current !== request) return
      preparing.current = null
      if (failure || descendants > 0) {
        if (failure) setError(failure instanceof Error ? failure.message : String(failure))
        else setConfirm({ ids, descendants })
        setBusy(null)
        return
      }
    }
    try {
      await commit(ids, action === 'archive', false)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(null)
    }
  }
  const dialog = confirm ? <ArchiveManyDialog {...confirm} onSubmit={include => commit(confirm.ids, true, include)} onClose={() => setConfirm(null)} /> : null
  return { active, selected, enter, exit, toggle, toggleAll, allSelected, shown: rows.length, targets, run, busy, status, error, dialog }
}

export type SessionSelection = ReturnType<typeof useSessionSelection>

function ArchiveManyDialog({ ids, descendants, onSubmit, onClose }: { ids: string[]; descendants: number; onSubmit: (includeDescendants: boolean) => Promise<void>; onClose: () => void }) {
  const { t } = useI18n()
  const [include, setInclude] = useState(false)
  return <ConfirmDialog tone="default" title={t('system.sessions.select.confirmTitle', { count: ids.length })}
    confirmLabel={t('sessionList.archive.confirmMany', { count: ids.length + (include ? descendants : 0) })}
    onConfirm={() => onSubmit(include)} onClose={onClose}
    body={<label data-archive-descendants className="flex min-h-11 cursor-pointer items-center gap-2 md:min-h-0">
      <input type="checkbox" checked={include} onChange={event => setInclude(event.currentTarget.checked)} />
      <span>{t('sessionList.archive.descendants', { count: descendants })}</span>
    </label>} />
}

function ArchiveActions({ selection, className = '' }: { selection: SessionSelection; className?: string }) {
  const { t } = useI18n()
  return <>{(['archive', 'unarchive'] as const).map(action => {
    const count = selection.targets[action].length
    const Icon = selection.busy === action ? Loader2 : action === 'archive' ? Archive : ArchiveRestore
    return <button key={action} type="button" data-selection-action={action} className={`fw-button ${className}`}
      disabled={count === 0 || count > SESSION_ARCHIVE_LIMIT || !!selection.busy} onClick={() => void selection.run(action)}>
      <Icon aria-hidden="true" className={`h-4 w-4 ${selection.busy === action ? 'animate-spin motion-reduce:animate-none' : ''}`} />
      {count ? t(action === 'archive' ? 'system.sessions.select.archive' : 'system.sessions.select.unarchive', { count })
        : t(action === 'archive' ? 'sessionList.menu.archive' : 'sessionList.menu.unarchive')}
    </button>
  })}</>
}

/** Above the list while selecting: how many are selected, Select all, the actions and Done. */
export function SessionSelectionBar({ selection, phone }: { selection: SessionSelection; phone: boolean }) {
  const { t } = useI18n()
  const { selected, targets, status, error } = selection
  const tooMany = Math.max(targets.archive.length, targets.unarchive.length) > SESSION_ARCHIVE_LIMIT
  const size = phone ? 'min-h-11' : 'fw-button-compact'
  return <div data-session-selection-bar className="sticky top-0 z-10 mb-2 rounded-fw-md border border-fw-border bg-fw-surface px-3 py-2">
    <div className="flex flex-wrap items-center gap-2">
      <strong className="text-fw-control font-medium tabular-nums text-fw-text-strong" aria-live="polite">{t('system.sessions.select.count', { count: selected.size })}</strong>
      <button type="button" data-selection-all className={`fw-button fw-button-ghost ${size}`} disabled={selection.shown === 0} onClick={selection.toggleAll}>
        {selection.allSelected ? t('system.sessions.select.none') : t('system.sessions.select.all', { count: selection.shown })}
      </button>
      <div className="ml-auto flex items-center gap-2">
        {!phone && <ArchiveActions selection={selection} className="fw-button-compact" />}
        <button type="button" data-selection-done className={`fw-button ${phone ? '' : 'fw-button-ghost'} ${size}`} onClick={selection.exit}>{t('system.sessions.select.done')}</button>
      </div>
    </div>
    {tooMany ? <p className="mt-1 text-fw-small text-fw-text-muted">{t('system.sessions.select.limit', { count: SESSION_ARCHIVE_LIMIT })}</p> : null}
    {error ? <p role="alert" className="mt-1 break-words text-fw-small text-fw-danger">{error}</p> : null}
    <p role="status" data-selection-status className={`text-fw-small text-fw-success ${status ? 'mt-1' : ''}`}>{status}</p>
    {selection.dialog}
  </div>
}

/** The actions at the bottom of a phone, within thumb reach. */
export function SessionSelectionActions({ selection }: { selection: SessionSelection }) {
  return <div data-session-selection-actions className="sticky bottom-0 z-10 mt-2 grid grid-cols-2 gap-2 rounded-fw-md border border-fw-border bg-fw-surface p-2">
    <ArchiveActions selection={selection} className="min-h-11" />
  </div>
}

const LONG_PRESS_MS = 500
const LONG_PRESS_SLOP = 10

/**
 * Row handlers for a touch long press. A mouse, a scroll or a press on a button inside never counts.
 * They stay attached while `enabled` is false, to swallow the click that ends the press.
 */
export function useLongPress(onLongPress: ((id: string) => void) | undefined, enabled: boolean) {
  const press = useRef<{ timer: number; x: number; y: number } | null>(null)
  const touch = useRef(false)
  // The tap that ends a long press isn't a click on the row.
  const fired = useRef(false)
  const cancel = () => { if (press.current) window.clearTimeout(press.current.timer); press.current = null }
  useEffect(() => cancel, [])
  return (id: string) => onLongPress ? {
    onPointerDown: (event: React.PointerEvent) => {
      cancel()
      fired.current = false
      touch.current = event.pointerType === 'touch'
      if (!enabled || !touch.current || (event.target as Element).closest('button')) return
      press.current = { x: event.clientX, y: event.clientY, timer: window.setTimeout(() => { press.current = null; fired.current = true; onLongPress(id) }, LONG_PRESS_MS) }
    },
    onPointerMove: (event: React.PointerEvent) => {
      if (press.current && Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > LONG_PRESS_SLOP) cancel()
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onContextMenu: (event: React.MouseEvent) => { if (touch.current) event.preventDefault() },
    onClickCapture: (event: React.MouseEvent) => { if (fired.current) { fired.current = false; event.preventDefault(); event.stopPropagation() } },
  } : {}
}
