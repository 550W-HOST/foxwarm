// Writing text to the clipboard, for every copy button.

/**
 * Copies through the browser's copy command by answering its `copy` event. It needs no permission,
 * works on plain-HTTP pages and leaves focus and selection alone. Returns whether the event came:
 * some browsers send none without a selection.
 */
export function copyThroughEvent(text: string, doc: Document = document): boolean {
  let copied = false
  const onCopy = (event: ClipboardEvent) => {
    if (!event.clipboardData) return
    event.clipboardData.setData('text/plain', text)
    event.preventDefault()
    event.stopImmediatePropagation()
    copied = true
  }
  doc.addEventListener('copy', onCopy, true)
  try { doc.execCommand('copy') } catch { /* Not copied. */ } finally { doc.removeEventListener('copy', onCopy, true) }
  return copied
}

/** Copies a selected temporary field, then gives focus back without scrolling. */
function copyThroughField(text: string): boolean {
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null
  const field = document.createElement('textarea')
  field.value = text
  field.readOnly = true
  field.style.cssText = 'position:fixed;top:0;opacity:0;pointer-events:none'
  // Inside the open dialog, focus never leaves it.
  const container = focused?.closest('dialog, [role="dialog"]') ?? document.body
  container.append(field)
  try {
    field.focus({ preventScroll: true })
    field.select()
    return document.execCommand('copy')
  } catch { return false } finally {
    field.remove()
    focused?.focus({ preventScroll: true })
  }
}

/**
 * Copies `text`; rejects when the browser allows no way to. Browsers offer the Clipboard API only
 * on HTTPS and on this computer, so a page open from another device over HTTP uses the others.
 */
export async function copyTextToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return } catch { /* Refused; the copy command may still work. */ }
  }
  if (!copyThroughEvent(text) && !copyThroughField(text)) throw new Error('The browser rejected the copy command.')
}
