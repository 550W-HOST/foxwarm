// The line of text at the top of the timeline, for holding it in place while the conversation's
// width changes. Row anchors alone don't: the text above a reader inside a long message wraps
// again, and the nearest row may be the next message.

export interface ReadingLine {
  text: Range
  /** The line's distance from the scroller's top, in px. */
  offsetPx: number
}

type CaretDocument = Document & {
  caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null
  caretRangeFromPoint?: (x: number, y: number) => Range | null
}

function caretAt(x: number, y: number): { node: Node; offset: number } | null {
  const doc = document as CaretDocument
  const position = doc.caretPositionFromPoint?.(x, y)
  if (position) return { node: position.offsetNode, offset: position.offset }
  const range = doc.caretRangeFromPoint?.(x, y)
  return range ? { node: range.startContainer, offset: range.startOffset } : null
}

const offsetOf = (text: Range, scroller: HTMLElement) => {
  const line = text.getClientRects()[0]
  return line ? line.top - scroller.getBoundingClientRect().top : null
}

/** The first line of `content` text that is fully in view. */
export function findReadingLine(scroller: HTMLElement, content: HTMLElement): ReadingLine | null {
  const view = scroller.getBoundingClientRect()
  const x = content.getBoundingClientRect().left + 24
  for (let y = view.top + 4; y < view.bottom; y += 8) {
    const caret = caretAt(x, y)
    if (caret?.node.nodeType !== Node.TEXT_NODE || !content.contains(caret.node)) continue
    const length = (caret.node as Text).length
    if (!length) continue
    const text = document.createRange()
    const start = Math.min(caret.offset, length - 1)
    text.setStart(caret.node, start)
    text.setEnd(caret.node, start + 1)
    const offsetPx = offsetOf(text, scroller)
    if (offsetPx !== null && offsetPx >= 0 && offsetPx < view.height) return { text, offsetPx }
  }
  return null
}

/** Scrolls the line back to where it was; false when its text is no longer in the page. */
export function restoreReadingLine(scroller: HTMLElement, line: ReadingLine): boolean {
  const current = line.text.startContainer.isConnected ? offsetOf(line.text, scroller) : null
  if (current === null) return false
  if (Math.abs(current - line.offsetPx) >= 0.5) scroller.scrollTop += current - line.offsetPx
  return true
}
