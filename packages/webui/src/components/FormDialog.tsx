import { useContext, useId, useLayoutEffect, useRef, type FormEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { onDialogCancel, useBackdropDismiss } from './backdropDismiss'
import { OverlayOwnerVisible } from './menuPositioning'
import { useI18n } from '../i18n/react'

/**
 * A short form in a modal dialog, for adding one object from a Management header action (Add
 * secret). Built like ConfirmDialog: a native modal `<dialog>`, Cancel and the submit button at the
 * bottom right, Escape and the backdrop cancel unless a request is running, and focus returning to
 * the opener. The first `data-autofocus` field takes the focus.
 */
export default function FormDialog({ title, description, submitLabel, hideCancel, busy = false, canSubmit = true, error, onSubmit, onClose, children, ...rest }: {
  title: string
  description?: ReactNode
  submitLabel: string | null
  hideCancel?: boolean
  busy?: boolean
  canSubmit?: boolean
  error?: string | null
  onSubmit: () => void
  onClose: () => void
  children: ReactNode
} & { [key: `data-${string}`]: string | boolean | undefined }) {
  const { t } = useI18n()
  const dialog = useRef<HTMLDialogElement>(null)
  const opener = useRef<Element | null>(null)
  const visible = useContext(OverlayOwnerVisible)
  const titleId = useId()
  const dismiss = () => { if (!busy) onClose() }
  const backdrop = useBackdropDismiss(dismiss)
  useLayoutEffect(() => {
    const element = dialog.current!
    if (!visible) return
    opener.current ??= document.activeElement
    element.showModal()
    element.querySelector<HTMLElement>('[data-autofocus]')?.focus()
    return () => element.close()
  }, [visible])
  useLayoutEffect(() => () => {
    const target = opener.current
    if (target instanceof HTMLElement && target.isConnected) target.focus({ preventScroll: true })
  }, [])
  useLayoutEffect(() => {
    if (!busy && error && document.activeElement === document.body) dialog.current?.querySelector<HTMLButtonElement>('[data-form-dialog-submit]')?.focus()
  }, [busy, error])
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (submitLabel !== null && !busy && canSubmit) onSubmit()
  }
  return createPortal(
    <dialog ref={dialog} aria-labelledby={titleId} {...rest} {...backdrop}
      onCancel={onDialogCancel(dismiss)}
      className="m-auto w-[min(520px,calc(100vw-32px))] max-h-[90dvh] overflow-y-auto rounded-fw-lg border border-fw-border bg-fw-surface-raised p-0 text-fw-text shadow-fw-float backdrop:bg-fw-overlay/70">
      <form onSubmit={submit} aria-busy={busy || undefined}>
        <div className="px-5 pb-4 pt-5">
          <h2 id={titleId} className="text-fw-title font-semibold text-fw-text-strong">{title}</h2>
          {description ? <div className="mt-1 text-fw-control text-fw-text-muted">{description}</div> : null}
          <div className="mt-4 space-y-4">{children}</div>
          {error ? <p role="alert" className="mt-3 break-words text-fw-control text-fw-danger">{error}</p> : null}
        </div>
        <div className="flex flex-wrap justify-end gap-2 px-5 pb-5">
          {!hideCancel && <button type="button" className="fw-button" disabled={busy} onClick={dismiss}>{t('common.cancel')}</button>}
          {submitLabel !== null && <button type="submit" data-form-dialog-submit className="fw-button fw-button-primary" disabled={busy || !canSubmit}>{busy ? t('common.saving') : submitLabel}</button>}
        </div>
      </form>
    </dialog>,
    document.body,
  )
}
