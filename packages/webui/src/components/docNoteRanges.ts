// Where notes sit in a rendered document: a selection to its words and source lines, and back.
import { SOURCE_LINES_ATTRIBUTE } from './markdownRenderer'
import { parseLines } from '../docNotes'

const SKIPPED = 'button, svg, style, script, textarea, input, select, [aria-hidden="true"], [data-search-exclude]'
const BLOCK = `[${SOURCE_LINES_ATTRIBUTE}]`

const elementOf = (node: Node) => node instanceof Element ? node : node.parentElement
export const noteBlock = (root: Element, node: Node): HTMLElement | null => {
  const block = elementOf(node)?.closest<HTMLElement>(BLOCK)
  return block && root.contains(block) ? block : null
}
const blockLines = (block: Element | null) => parseLines(block?.getAttribute(SOURCE_LINES_ATTRIBUTE) ?? undefined)

/** The source lines from the first to the last block of a range. */
export function rangeLines(root: Element, first: Node, last: Node): { start: number; end: number } | null {
  const start = blockLines(noteBlock(root, first)), end = blockLines(noteBlock(root, last))
  return start && end ? { start: Math.min(start.start, end.start), end: Math.max(start.end, end.end) } : null
}

const words = (value: string) => value.replace(/\s+/g, '')

/** The quoted words in the rendered document, near `lines`; else the blocks those lines became. */
export function locateNote(root: Element, quote: string, lines: string | undefined): Range | null {
  const near = parseLines(lines)
  const wanted = words(quote.replace(/…$/, ''))
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, node =>
    node instanceof Text ? NodeFilter.FILTER_ACCEPT : (node as Element).matches(SKIPPED) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP)
  const nodes: Array<{ node: Text; at: number }> = []
  let joined = ''
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const own = words(node.data)
    if (own) { nodes.push({ node, at: joined.length }); joined += own }
  }
  const point = (offset: number): [Text, number] => {
    const { node, at } = nodes.findLast(entry => entry.at <= offset)!
    let left = offset - at
    for (let index = 0; index < node.length; index++) if (!/\s/.test(node.data[index]) && left-- === 0) return [node, index]
    return [node, node.length]
  }
  if (wanted) for (let from = joined.indexOf(wanted); from >= 0; from = joined.indexOf(wanted, from + 1)) {
    const range = document.createRange()
    const [last, end] = point(from + wanted.length - 1)
    range.setStart(...point(from))
    range.setEnd(last, end + 1)
    const at = rangeLines(root, range.startContainer, range.endContainer)
    if (!near || at && at.start <= near.end && at.end >= near.start) return range
  }
  if (!near) return null
  const blocks = [...root.querySelectorAll(BLOCK)].filter(block => {
    const own = blockLines(block)
    return own && own.start <= near.end && own.end >= near.start && !block.querySelector(BLOCK)
  })
  if (!blocks.length) return null
  const range = document.createRange()
  range.setStartBefore(blocks[0])
  range.setEndAfter(blocks.at(-1)!)
  return range
}
