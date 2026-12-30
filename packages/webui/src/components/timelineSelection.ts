// Reads what a selection (or a whole message element) in the timeline says and which persisted
// messages it comes from. Rows name their message in `data-quote-source` (`quoteSource`); an empty value marks a
// row that has no persisted sequence yet (queued, streaming) and can't be quoted.
import { messageQuoteReference, type QuoteReference } from '../messageQuote'

export const QUOTE_SOURCE_ATTRIBUTE = 'data-quote-source'

/** One reference for everything a quote touches; a block mixed with anything else counts as its raw range. */
export function combineQuoteSources(sources: ReadonlySet<string>): QuoteReference | null {
  if (!sources.size || sources.has('')) return null
  const parsed = [...sources].map(source => /^(?:(B#\d+):)?(\d+)(?:-(\d+))?$/.exec(source))
  if (parsed.some(match => !match)) return null
  if (parsed.length === 1 && parsed[0]![1]) return parsed[0]![1]
  return messageQuoteReference(Math.min(...parsed.map(match => Number(match![2]))), Math.max(...parsed.map(match => Number(match![3] ?? match![2]))))
}

// Controls, icons and presentation-only text that isn't part of what a message says.
const SKIPPED = 'button:not([data-message-reference]), svg, style, script, textarea, input, select, dialog, [role="dialog"], [aria-hidden="true"], [data-search-exclude]'
const QUOTE_BLOCK = '[data-message-quote-block]'

function blockOf(node: Node): Element | null {
  let element = node.parentElement
  while (element && /^(inline|contents|ruby)/.test(getComputedStyle(element).display)) element = element.parentElement
  return element
}

/** How two blocks of text are laid out relative to each other: side by side or one below the other. */
function separator(previous: Element | null, next: Element | null): string {
  let common: Element | null = previous
  while (common && !common.contains(next)) common = common.parentElement
  if (!common) return '\n'
  const { display, flexDirection } = getComputedStyle(common)
  return display.includes('table-row') && !display.includes('group') ? '\t' : display.includes('flex') && flexDirection.startsWith('row') ? ' ' : '\n'
}

export interface TimelineExcerpt {
  text: string
  sources: Set<string>
  /** The first and last pieces of text that belong to a message, for placing something beside them. */
  first: Range | null
  last: Range | null
}

/** The readable text of `range` within `root`, as it is laid out; text outside any row is left out. */
export function readTimelineRange(root: Element, range: Range, options: { skipQuotes?: boolean } = {}): TimelineExcerpt {
  const result: TimelineExcerpt = { text: '', sources: new Set(), first: null, last: null }
  const within = (element: Element | null | undefined, selector: string) => {
    const match = element?.closest(selector)
    return match && root.contains(match) ? match : null
  }
  const ancestor = range.commonAncestorContainer
  let scope = ancestor instanceof Element ? ancestor : ancestor.parentElement
  if (!scope) return result
  if (!root.contains(scope)) scope = root
  if (within(scope, SKIPPED)) return result
  // A formula is quoted whole, as its TeX.
  scope = within(scope, '.katex')?.parentElement ?? scope
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, node => {
    if (!range.intersectsNode(node)) return NodeFilter.FILTER_REJECT
    if (!(node instanceof Element)) return NodeFilter.FILTER_ACCEPT
    if (node.matches(SKIPPED)) return NodeFilter.FILTER_REJECT
    if (options.skipQuotes && node.parentElement?.closest(QUOTE_BLOCK)) return NodeFilter.FILTER_REJECT
    if (options.skipQuotes && node.matches(QUOTE_BLOCK)) return NodeFilter.FILTER_ACCEPT
    if (node.parentElement?.closest('.katex')) return NodeFilter.FILTER_REJECT
    return node.matches('.katex, br') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP
  })
  let previousBlock: Element | null = null
  let text = ''
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const element = node instanceof Element ? node : node.parentElement!
    if (node instanceof Text && element.closest('.katex')) continue
    if (options.skipQuotes && element.closest(QUOTE_BLOCK)) {
      // A left-out quote still separates the text around it.
      if (text && !text.endsWith('\n')) text += '\n'
      continue
    }
    const source = within(element, `[${QUOTE_SOURCE_ATTRIBUTE}]`)?.getAttribute(QUOTE_SOURCE_ATTRIBUTE)
    if (source === null || source === undefined) continue
    if (element.checkVisibility?.() === false) continue
    if (element.tagName === 'BR') { text += '\n'; continue }
    let piece: string
    const own = document.createRange()
    if (node instanceof Text) {
      const start = node === range.startContainer ? range.startOffset : 0
      const end = node === range.endContainer ? range.endOffset : node.length
      if (end <= start) continue
      own.setStart(node, start)
      own.setEnd(node, end)
      piece = node.data.slice(start, end)
      if (!/^(pre|break-spaces)/.test(getComputedStyle(element).whiteSpace)) piece = piece.replace(/\s+/g, ' ')
    } else {
      own.selectNode(node)
      const tex = element.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim()
      piece = tex ? element.closest('.katex-display') ? `$$${tex}$$` : `$${tex}$` : element.textContent || ''
    }
    const block = blockOf(node)
    if (piece.trim()) {
      if (previousBlock && block !== previousBlock) {
        const join = separator(previousBlock, block)
        if (join !== '\n' || !text.endsWith('\n')) text = text.replace(/ +$/, '') + join
      }
      previousBlock = block
      result.sources.add(source)
      result.first ??= own
      result.last = own
      text += piece
    } else if (previousBlock === block) text += piece
  }
  result.text = text
  return result
}

/** A whole message, as its card or bubble shows it. Quotes inside it stand for other messages. */
export function readTimelineElement(element: Element): string {
  const root = element.closest(`[${QUOTE_SOURCE_ATTRIBUTE}]`) || element
  const range = document.createRange()
  range.selectNodeContents(element)
  return readTimelineRange(root, range, { skipQuotes: true }).text
}

export type Box = { left: number; top: number; right: number; bottom: number }

/**
 * Where a bar beside a selection goes. With a mouse it sits past the end the pointer released:
 * below a selection made downwards, above one made upwards, on the other side when that one has
 * no room. On touch it goes below, clear of the handles; without room there (the last message,
 * just above the composer) it goes above, past the system's own callout. A selection that leaves
 * neither has the bar within it, never on its last line. Null when no part of it is visible.
 */
export function placeSelectionBar({ start, end, region, width, height, backward, touch }: {
  start: Box
  end: Box
  region: Box
  width: number
  height: number
  backward: boolean
  touch: boolean
}): { left: number; top: number } | null {
  if (end.bottom <= region.top || start.top >= region.bottom) return null
  // On touch the handles hang below the last line, and the system callout sits above the first.
  const gap = touch ? 28 : 6
  const gapAbove = touch ? 64 : 6
  const gutter = 8
  const at = (center: number, top: number) => ({
    left: Math.max(region.left + gutter, Math.min(center - width / 2, region.right - gutter - width)),
    top,
  })
  const below = end.bottom + gap + height <= region.bottom - 2 ? at(end.right, end.bottom + gap) : null
  const above = start.top - gapAbove - height >= region.top + 2 ? at(start.left, start.top - gapAbove - height) : null
  const placed = backward && !touch ? above ?? below : below ?? above
  if (placed) return placed
  return backward && !touch ? at(start.left, region.top + gutter) : at(end.right, Math.min(region.bottom, end.top) - gutter - height)
}
