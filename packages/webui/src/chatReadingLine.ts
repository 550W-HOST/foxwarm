// The line of text at the top of the timeline, for holding it in place while the conversation's
// width changes. Row anchors alone don't: the text above a reader inside a long message wraps
// again, and the nearest row may be the next message.

import { outputPlace } from './components/renderedMatches'

export interface ReadingLine {
  /** The held character. A position rather than a Range, which an update of its node's text resets. */
  node: Text
  index: number
  /** The node's text through that character; an append keeps it, other text doesn't. */
  through: string
  /** The elements around it, innermost first, with its position in the text of each: a reply being
   * streamed replaces its text nodes on every update. */
  within: { element: Element; at: number }[]
  /** Its place in the whole text of a long tool output, which at another width shows other parts of it. */
  output: { element: Element; at: number } | null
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

function offsetOf(node: Text, index: number, scroller: HTMLElement): number | null {
  const character = document.createRange()
  character.setStart(node, index)
  character.setEnd(node, index + 1)
  const line = character.getClientRects()[0]
  return line ? line.top - scroller.getBoundingClientRect().top : null
}

const CONTEXT = 64

function positionsWithin(node: Text, index: number, content: HTMLElement): ReadingLine['within'] {
  const within: ReadingLine['within'] = []
  let at = index
  for (let child: Node = node; child !== content && child.parentElement; child = child.parentElement) {
    for (let before = child.previousSibling; before; before = before.previousSibling) {
      if (before.nodeType === Node.TEXT_NODE || before.nodeType === Node.ELEMENT_NODE) at += before.textContent!.length
    }
    within.push({ element: child.parentElement, at })
  }
  return within
}

function positionInOutput(node: Text, within: ReadingLine['within']): ReadingLine['output'] {
  const text = node.parentElement?.closest<HTMLElement>('[data-text-start]'), element = text?.closest('[data-output-text]')
  const inText = within.find(item => item.element === text)
  return element && inText ? { element, at: Number(text!.dataset.textStart) + inText.at } : null
}

/** Finds the held character again, in a new node if its own was replaced; false when its text changed. */
function locate(scroller: HTMLElement, line: ReadingLine): boolean {
  const mounted = scroller.contains(line.node)
  if (mounted && line.node.data.startsWith(line.through)) return true
  const place = line.output && scroller.contains(line.output.element) ? outputPlace(line.output.element, line.output.at) : null
  if (place && place.node.data[place.index] === line.through.at(-1)) {
    Object.assign(line, { ...place, through: place.node.data.slice(0, place.index + 1) })
    return true
  }
  if (mounted) return false
  const around = line.within.find(({ element }) => scroller.contains(element))
  if (!around) return false
  const walker = document.createTreeWalker(around.element, NodeFilter.SHOW_TEXT)
  let index = around.at
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    if (index >= node.length) { index -= node.length; continue }
    const through = node.data.slice(0, index + 1)
    if (!through.endsWith(line.through.slice(-CONTEXT))) return false
    Object.assign(line, { node, index, through })
    return true
  }
  return false
}

/** The first line of `content` text that is fully in view. */
export function findReadingLine(scroller: HTMLElement, content: HTMLElement): ReadingLine | null {
  const view = scroller.getBoundingClientRect()
  const x = content.getBoundingClientRect().left + 24
  for (let y = view.top + 4; y < view.bottom; y += 8) {
    const caret = caretAt(x, y)
    if (caret?.node.nodeType !== Node.TEXT_NODE || !content.contains(caret.node)) continue
    const node = caret.node as Text
    if (!node.length) continue
    const index = Math.min(caret.offset, node.length - 1)
    const offsetPx = offsetOf(node, index, scroller)
    if (offsetPx !== null && offsetPx >= 0 && offsetPx < view.height) {
      const within = positionsWithin(node, index, content)
      return { node, index, through: node.data.slice(0, index + 1), within, output: positionInOutput(node, within), offsetPx }
    }
  }
  return null
}

function currentOffset(scroller: HTMLElement, line: ReadingLine): number | null {
  return locate(scroller, line) ? offsetOf(line.node, line.index, scroller) : null
}

/** Whether the line is still where it was held. */
export function readingLineInPlace(scroller: HTMLElement, line: ReadingLine): boolean {
  const current = currentOffset(scroller, line)
  return current !== null && Math.abs(current - line.offsetPx) <= 1
}

/** Scrolls the line back to where it was; false when its text is no longer in the page. */
export function restoreReadingLine(scroller: HTMLElement, line: ReadingLine): boolean {
  const current = currentOffset(scroller, line)
  if (current === null) return false
  if (Math.abs(current - line.offsetPx) >= 0.5) scroller.scrollTop += current - line.offsetPx
  return true
}
