// Tab stays inside an open modal dialog (`aria-modal="true"` or a native modal `<dialog>`): from its last control it wraps to
// the first, and focus that is behind the dialog comes back into it. Dialogs that handle Tab
// themselves prevent the event first; popups a dialog opens (menus, lists) keep their own Tab.
const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]'

const visible = (element: Element) => element.getClientRects().length > 0

/**
 * The topmost open modal. A native modal `<dialog>` (`showModal()`) sits in the top layer above
 * every `aria-modal` element outside it, so the last open one scopes the search; within that scope,
 * the last visible `aria-modal` element in document order, else the dialog itself.
 */
function topModal(doc: Document): HTMLElement | null {
  const dialogs = [...doc.querySelectorAll<HTMLDialogElement>('dialog[open]')].filter(dialog => dialog.matches(':modal'))
  const scope = dialogs[dialogs.length - 1]
  const modals = [...doc.querySelectorAll<HTMLElement>('[aria-modal="true"]')].filter(element => visible(element) && (!scope || scope.contains(element)))
  return modals[modals.length - 1] ?? scope ?? null
}

export function installModalFocusTrap(win: Window = window): void {
  // On the window, so a dialog's own document or React handler runs first.
  win.addEventListener('keydown', event => {
    if (event.key !== 'Tab' || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
    const modal = topModal(win.document)
    if (!modal) return
    const active = win.document.activeElement
    if (active instanceof Element && active.closest('[role="menu"], [role="listbox"], [role="dialog"]:not([aria-modal="true"])') && !modal.contains(active)) return
    const items = [...modal.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(visible)
    if (!items.length) return
    const first = items[0]
    const last = items[items.length - 1]
    // The dialog itself holding focus counts as outside its controls: Shift+Tab goes to the last one.
    const inside = active instanceof Node && active !== modal && modal.contains(active)
    const next = !inside ? (event.shiftKey ? last : first)
      : event.shiftKey && active === first ? last
      : !event.shiftKey && active === last ? first
      : null
    if (!next) return
    event.preventDefault()
    next.focus()
  })
}
