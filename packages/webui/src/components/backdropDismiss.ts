import { useRef, type MouseEvent as ReactMouseEvent, type SyntheticEvent, type PointerEvent as ReactPointerEvent } from 'react'

/** The backdrop itself: the overlay element, or the area outside a native modal dialog's box (its ::backdrop). */
function onBackdrop(event: ReactMouseEvent<HTMLElement>) {
  const element = event.currentTarget
  if (event.target !== element) return false
  if (!(element instanceof HTMLDialogElement)) return true
  const box = element.getBoundingClientRect()
  return event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom
}

/**
 * Click-to-dismiss handlers for a modal's backdrop element or native modal `<dialog>`. A click
 * dismisses only when its primary press and its release were both on the backdrop, so a text
 * selection dragged out of the dialog, a press that ends inside it and a native dialog's own
 * padding or scrollbar keep it open. Dismissal waits for the click, so nothing under the backdrop
 * receives the release.
 */
export function useBackdropDismiss(onDismiss: () => void) {
  const pressed = useRef(false)
  return {
    onPointerDownCapture: (event: ReactPointerEvent<HTMLElement>) => { pressed.current = event.isPrimary && event.button === 0 && onBackdrop(event) },
    onPointerUpCapture: (event: ReactPointerEvent<HTMLElement>) => { if (!onBackdrop(event)) pressed.current = false },
    onClick: (event: ReactMouseEvent<HTMLElement>) => {
      if (!pressed.current || !onBackdrop(event)) return
      pressed.current = false
      onDismiss()
    },
  }
}

/**
 * `onCancel` of a native modal `<dialog>`: Escape (or the system's back gesture) closes this dialog
 * through `onDismiss`. React passes the event of a dialog opened from inside this one, and that of a
 * file field, up to here as well; those are not this dialog's.
 */
export function onDialogCancel(onDismiss: () => void) {
  return (event: SyntheticEvent<HTMLDialogElement>) => {
    if (event.target !== event.currentTarget) return
    event.preventDefault()
    onDismiss()
  }
}
