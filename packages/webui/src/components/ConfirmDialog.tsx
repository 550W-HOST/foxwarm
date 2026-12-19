import { useCallback, useContext, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Loader2 } from 'lucide-react'
import { useBackdropDismiss } from './backdropDismiss'
import { OverlayOwnerVisible } from './menuPositioning'
import { useI18n } from '../i18n/react'

export interface ConfirmOptions {
  /** A question naming the action and the kind of object: "Delete timer?". */
  title: string
  /** The object's display name and one sentence on the consequence. */
  body?: ReactNode
  /** The verb on the confirming button: "Delete". */
  confirmLabel: string
  /** `danger` for destructive actions (default), `default` for other irreversible ones. */
  tone?: 'danger' | 'default'
  /**
   * Runs the action. While it runs both buttons are disabled; a rejection shows its message in the
   * dialog and keeps it open; success closes it.
   */
  onConfirm?: () => Promise<void> | void
  /** Replaces "Cancel" where the verb itself is Cancel: "Keep exporting" beside "Cancel export". */
  cancelLabel?: string
  /** Keeps the confirming button off, for example until the object's name is typed in `body`. */
  confirmDisabled?: boolean
}

/**
 * The in-app confirmation for irreversible actions, replacing `window.confirm`. A native modal
 * `<dialog>` keeps focus inside and makes the page inert; Cancel (or a `data-autofocus` field) has the initial focus, Escape and
 * the backdrop cancel, and focus returns to the opener on close. Inside a retained Management
 * section it hides with the section and returns with it.
 */
export function ConfirmDialog({ title, body, confirmLabel, tone = 'danger', onConfirm, confirmDisabled = false, cancelLabel, onClose }: ConfirmOptions & { onClose: (confirmed: boolean) => void }) {
  const { t } = useI18n()
  const dialog = useRef<HTMLDialogElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  const opener = useRef<Element | null>(null)
  const visible = useContext(OverlayOwnerVisible)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const titleId = useId()
  const bodyId = useId()
  const dismiss = () => { if (!busy) onClose(false) }
  const backdrop = useBackdropDismiss(dismiss)
  useLayoutEffect(() => {
    const element = dialog.current!
    if (!visible) return
    opener.current ??= document.activeElement
    element.showModal()
    // A field the confirmation needs (`data-autofocus` in the body) takes the focus; otherwise Cancel.
    const field = element.querySelector<HTMLElement>('[data-autofocus]')
    ;(field ?? cancel.current)?.focus()
    return () => element.close()
  }, [visible])
  // Return focus to the opener when the dialog goes away.
  useLayoutEffect(() => () => {
    const target = opener.current
    if (target instanceof HTMLElement && target.isConnected) target.focus({ preventScroll: true })
  }, [])
  const confirm = async () => {
    if (!onConfirm) { onClose(true); return }
    setBusy(true); setError('')
    try {
      await onConfirm()
      onClose(true)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      setBusy(false)
    }
  }
  return createPortal(
    <dialog ref={dialog} role="alertdialog" aria-labelledby={titleId} aria-describedby={body ? bodyId : undefined} data-confirm-dialog {...backdrop}
      onCancel={event => { event.preventDefault(); dismiss() }}
      className="m-auto w-[min(440px,calc(100vw-32px))] max-h-[90dvh] overflow-y-auto rounded-fw-lg border border-fw-border bg-fw-surface-raised p-0 text-fw-text shadow-fw-float backdrop:bg-fw-overlay/70">
      <div className="px-5 pb-4 pt-5">
        <h2 id={titleId} className="text-fw-title font-semibold text-fw-text-strong">{title}</h2>
        {body ? <div id={bodyId} data-confirm-dialog-body className="mt-2 break-words text-fw-ui text-fw-text">{body}</div> : null}
        {error ? <p role="alert" className="mt-3 break-words text-fw-control text-fw-danger">{error}</p> : null}
      </div>
      <div className="flex flex-wrap justify-end gap-2 px-5 pb-5">
        <button ref={cancel} type="button" data-confirm-dialog-cancel className="fw-button" disabled={busy} onClick={dismiss}>{cancelLabel ?? t('common.cancel')}</button>
        <button type="button" data-confirm-dialog-confirm aria-busy={busy || undefined} disabled={busy || confirmDisabled} onClick={() => { void confirm() }}
          className={`fw-button ${tone === 'danger' ? 'fw-button-danger' : 'fw-button-primary'}`}>
          {busy ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" /> : null}{confirmLabel}
        </button>
      </div>
    </dialog>,
    document.body,
  )
}

/**
 * `confirm(options)` opens a ConfirmDialog and resolves with whether the action was confirmed (and,
 * with `onConfirm`, completed). Render `dialog` somewhere in the caller.
 */
export function useConfirm() {
  const [request, setRequest] = useState<(ConfirmOptions & { resolve: (confirmed: boolean) => void }) | null>(null)
  const confirm = useCallback((options: ConfirmOptions) => new Promise<boolean>(resolve => setRequest({ ...options, resolve })), [])
  const dialog = request
    ? <ConfirmDialog {...request} onClose={confirmed => { request.resolve(confirmed); setRequest(null) }} />
    : null
  return { confirm, dialog }
}
