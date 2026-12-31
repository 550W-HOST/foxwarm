// Picks a folder on a Node by going through its folders, for people who don't know its path by heart.
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronRight, CornerLeftUp, Folder } from 'lucide-react'
import { filterEntries, isDriveList, type DirectoryEntry } from '../composerMentions'
import { expandHome, FOLDER_TIMEOUT_MS, HOME, parentFolder, readFolder, writtenPath } from '../nodeFolders'
import { normalizeCodePath } from '../vscodeWeb'
import { useI18n } from '../i18n/react'
import { onDialogCancel, useBackdropDismiss } from './backdropDismiss'

type Listing = { path: string; entries: DirectoryEntry[]; asked: object }

export default function NodeFolderDialog({ node, nodeLabel, initial, onPick, onClose }: {
  node: string
  nodeLabel: string
  /** Where to start; the home directory when it is empty or can't be opened. */
  initial: string
  onPick: (path: string) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  // `~/…` is written out once the Node has said where that is.
  const start = normalizeCodePath(initial) ?? (/^~[\\/]/.test(initial.trim()) ? initial.trim() : null)
  const [asked, setAsked] = useState<{ path: string }>({ path: start ?? HOME })
  const [listing, setListing] = useState<Listing | null>(null)
  const [error, setError] = useState<string | null>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const backdrop = useBackdropDismiss(onClose)
  useLayoutEffect(() => {
    const element = dialog.current!, opener = document.activeElement
    element.showModal()
    list.current?.focus()
    return () => { element.close(); if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true }) }
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    setError(null)
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(FOLDER_TIMEOUT_MS)])
    const path = asked.path === HOME ? Promise.resolve(HOME) : expandHome(node, asked.path, signal)
    path.then(path => readFolder(node, normalizeCodePath(path) ?? HOME, null, signal)).then(result => {
      if (controller.signal.aborted) return
      setListing({ path: normalizeCodePath(result.path) ?? '/', entries: filterEntries(result.entries, '').filter(entry => entry.directory), asked })
    }, cause => {
      if (controller.signal.aborted) return
      // The path typed so far may not exist; a Node too old to know `~` starts at the top.
      if (!listing && asked.path === start) setAsked({ path: HOME })
      else if (asked.path === HOME && cause?.code === 'InvalidPath') setAsked({ path: '/' })
      else setError(cause?.name === 'TimeoutError' ? t('agentCreation.folder.timeout') : cause instanceof Error ? cause.message : String(cause))
    })
    return () => controller.abort()
  }, [asked, node])
  const current = listing?.path ?? null
  useEffect(() => {
    list.current?.scrollTo(0, 0)
    // The row that was pressed is gone; Tab goes on from the new list.
    if (!dialog.current?.contains(document.activeElement)) list.current?.focus({ preventScroll: true })
  }, [listing])
  const go = (path: string) => setAsked({ path })
  const up = current === null ? null : parentFolder(current)
  const drives = !!listing && isDriveList(listing.path, listing.entries)
  return createPortal(
    <dialog ref={dialog} aria-labelledby={titleId} data-node-folder-dialog {...backdrop} onCancel={onDialogCancel(onClose)}
      // The form under this dialog also closes on Escape.
      onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }}
      className="m-auto w-[min(480px,calc(100vw-32px))] overflow-hidden rounded-fw-lg border border-fw-border bg-fw-surface-raised p-0 text-fw-text shadow-fw-float backdrop:bg-fw-overlay/70">
      <div className="flex max-h-[90dvh] flex-col">
        <div className="px-5 pb-3 pt-5">
          <h2 id={titleId} className="text-fw-title font-semibold text-fw-text-strong">{t('agentCreation.folder.title')}</h2>
          <p className="mt-1 text-fw-small text-fw-text-muted">{nodeLabel}</p>
        </div>
        <div className="flex items-center gap-1 border-y border-fw-border-muted px-3 py-1.5">
          <button type="button" data-node-folder-up disabled={up === null} onClick={() => go(up!)} aria-label={t('agentCreation.folder.up')} data-tooltip className="foxwarm-touch-target fw-button fw-button-ghost fw-button-icon"><CornerLeftUp className="h-4 w-4" aria-hidden="true" /></button>
          <span data-node-folder-path className="min-w-0 break-all font-mono text-fw-small text-fw-text-strong">{current === null || drives ? '' : writtenPath(current)}</span>
        </div>
        <div ref={list} tabIndex={-1} aria-busy={(!error && listing?.asked !== asked) || undefined} className="h-72 min-h-0 overflow-y-auto p-2 outline-none">
          {error ? (
            <div role="alert" className="px-3 py-2 text-fw-control text-fw-danger">
              <p className="break-words">{t('agentCreation.folder.failed')} {error}</p>
              <button type="button" className="mt-1 font-medium underline" onClick={() => setAsked({ ...asked })}>{t('common.retry')}</button>
            </div>
          ) : !listing ? <p role="status" className="px-3 py-2 text-fw-control text-fw-text-muted">{t('common.loading')}</p>
            : listing.entries.length ? listing.entries.map(entry => (
              <button key={entry.name} type="button" data-node-folder={entry.name} onClick={() => go(`${listing.path === '/' ? '' : listing.path}/${entry.name}`)}
                className="fw-panel-row flex min-h-fw-menu-item w-full items-center gap-2.5 px-3 text-left text-fw-control text-fw-text">
                <Folder className="h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate" title={entry.name}>{entry.name}</span>
                <ChevronRight className="h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />
              </button>
            )) : <p className="px-3 py-2 text-fw-control text-fw-text-muted">{t('agentCreation.folder.empty')}</p>}
        </div>
        <div className="flex justify-end gap-2 border-t border-fw-border-muted px-5 py-3">
          <button type="button" className="fw-button" onClick={onClose}>{t('common.cancel')}</button>
          <button type="button" data-node-folder-use className="fw-button fw-button-primary" disabled={listing?.asked !== asked || drives} onClick={() => onPick(writtenPath(listing!.path))}>{t('agentCreation.folder.use')}</button>
        </div>
      </div>
    </dialog>,
    document.body,
  )
}
