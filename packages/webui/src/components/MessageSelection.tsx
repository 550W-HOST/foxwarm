import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { ListEnd } from 'lucide-react'
import { formatCount } from '../i18n'
import { useI18n } from '../i18n/react'
import { selectionReference } from '../messageSelection'
import type { MessageDeletion } from '../useMessageDeletion'
import { ConfirmDialog } from './ConfirmDialog'

/** Whether the timeline below shows check boxes; separate from the choice, which changes with every press. */
export const SelectingMessagesContext = createContext(false)
export const MessageSelectionContext = createContext<Pick<MessageDeletion, 'selected' | 'toggle'> | null>(null)

/** Shows content without its links, buttons and disclosures. */
export function InertRow({ children }: { children: ReactNode }) {
  // React 18 has no `inert` property.
  return <div className="min-w-0" {...{ inert: '' }}>{children}</div>
}

/** One timeline row as a choice: a press anywhere on it checks the box. `entry` is null for a row that can't be deleted. */
export function SelectableRow({ entry, children }: { entry: string | null; children: ReactNode }) {
  const { t } = useI18n()
  const selection = useContext(MessageSelectionContext)
  const chosen = !!entry && !!selection?.selected.has(entry)
  return (
    <div data-select-row={entry ?? ''} data-selected={chosen || undefined}
      onClick={entry ? event => selection?.toggle(entry, event.shiftKey) : undefined}
      className={`foxwarm-select-row grid grid-cols-[1.25rem_minmax(0,1fr)] gap-2 rounded-fw-md px-2 py-2 select-none transition-colors duration-fw ${chosen ? 'bg-fw-accent-surface' : entry ? 'cursor-pointer hover:bg-fw-hover' : ''}`}>
      <div className="flex h-8 items-center">
        {/* The press bubbles to the row, which owns the change. */}
        {entry && <input type="checkbox" className="h-4 w-4 cursor-pointer" checked={chosen} onChange={() => {}} aria-label={t('chat.deleteMessages.select', { reference: selectionReference(entry) })} />}
      </div>
      <InertRow>{children}</InertRow>
    </div>
  )
}

/** Takes the composer's place while messages are being chosen. */
export function MessageDeletionBar({ deletion, running, shortcuts, onClose, onHeightChange }: {
  deletion: MessageDeletion
  running: boolean
  /** This Chat has the keyboard: Escape leaves. */
  shortcuts: boolean
  onClose: () => void
  onHeightChange: (height: number) => void
}) {
  const { t } = useI18n()
  // How many messages the open confirmation is about.
  const [confirming, setConfirming] = useState<number | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const { count, changed } = deletion
  // Nothing is left to confirm.
  useEffect(() => { if (changed) setConfirming(null) }, [changed])
  useEffect(() => {
    const root = rootRef.current!
    const report = () => onHeightChange(root.getBoundingClientRect().height)
    report()
    const observer = new ResizeObserver(report)
    observer.observe(root)
    return () => observer.disconnect()
  }, [onHeightChange])
  useEffect(() => { rootRef.current?.querySelector<HTMLElement>('[data-deletion-bar]')?.focus({ preventScroll: true }) }, [])
  useEffect(() => {
    if (!shortcuts || confirming !== null) return
    const leave = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open], [data-session-ui-settings-menu]')) return
      event.preventDefault()
      onClose()
    }
    document.addEventListener('keydown', leave)
    return () => document.removeEventListener('keydown', leave)
  }, [shortcuts, confirming, onClose])
  const note = deletion.changed ? t('chat.deleteMessages.changed') : running ? t('chat.deleteMessages.running') : null
  return (
    <div ref={rootRef} className="foxwarm-chat-composer foxwarm-content-gutter pointer-events-none absolute inset-x-0 bottom-0 z-20 pt-10">
      <div className="foxwarm-chat-composer-inner foxwarm-chat-column pointer-events-auto">
        <div data-deletion-bar role="group" tabIndex={-1} aria-label={t('chat.deleteMessages.title')}
          className="foxwarm-deletion-bar flex flex-wrap items-center gap-x-4 gap-y-3 rounded-fw-lg border border-fw-border bg-fw-surface-raised px-4 py-3 shadow-fw-float outline-none">
          <div className="min-w-0 flex-1 basis-48">
            <p role="status" data-deletion-summary className="text-fw-ui font-medium text-fw-text-strong tabular-nums">
              {count ? <>{t('chat.deleteMessages.selected', { count })}<span className="font-normal text-fw-text-muted"> · {t('chat.deleteMessages.tokens', { count: formatCount(deletion.tokens) })}</span></> : t('chat.deleteMessages.choose')}
            </p>
            {note && <p role={deletion.changed ? 'alert' : undefined} data-deletion-note className={`mt-0.5 text-fw-small ${deletion.changed ? 'text-fw-warning' : 'text-fw-text-muted'}`}>{note}</p>}
          </div>
          <div className="foxwarm-deletion-actions flex items-center gap-2">
            <button type="button" data-deletion-rest className="fw-button fw-button-ghost" disabled={!deletion.hasRest} onClick={deletion.selectRest}><ListEnd size={16} aria-hidden="true" />{t('chat.deleteMessages.rest')}</button>
            <button type="button" data-deletion-cancel className="fw-button fw-button-secondary" onClick={onClose}>{t('common.cancel')}</button>
            <button type="button" data-deletion-delete className="fw-button fw-button-danger" disabled={!count || running || !deletion.ready} onClick={() => setConfirming(count)}>{t('chat.deleteMessages.delete')}</button>
          </div>
        </div>
      </div>
      {confirming !== null && !changed && <ConfirmDialog title={t('chat.deleteMessages.confirm', { count: confirming })} body={t('chat.deleteMessages.consequence')} confirmLabel={t('common.delete')}
        onConfirm={async () => { if (await deletion.remove()) onClose() }} onClose={() => setConfirming(null)} />}
    </div>
  )
}
