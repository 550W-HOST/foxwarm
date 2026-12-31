export const literalOccurrences = (text: string, query: string): Array<{ offset: number; length: number }> => {
  if (!query) return []
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
  return [...text.matchAll(pattern)].map(match => ({ offset: match.index, length: match[0].length }))
}

/** DOM Ranges of the matches in a surface, across syntax/Markdown spans and without changing any
 * React-managed text nodes: all of them, or only the one at `ordinal`. The surface is walked and
 * matched once, so the cost doesn't multiply with the number of matches. */
export function findRenderedMatchRanges(surface: Element, query: string, ordinal?: number): Range[] {
  const walker = document.createTreeWalker(surface, NodeFilter.SHOW_TEXT)
  const nodes: Array<{ node: Text; end: number }> = []
  const texts: string[] = []
  let length = 0
  let node: Node | null
  while ((node = walker.nextNode())) {
    if (node.parentElement?.closest('[data-search-exclude]')) continue
    const text = node.textContent || ''
    texts.push(text)
    length += text.length
    nodes.push({ node: node as Text, end: length })
  }
  const found = literalOccurrences(texts.join(''), query)
  const ranges: Range[] = []
  // Matches come in text order, so both edges only move forward through the nodes. A start
  // exactly at a boundary belongs to the following included node, an end to the one before:
  // otherwise the Range would span excluded DOM between them.
  let first = 0
  let last = 0
  for (const match of ordinal === undefined ? found : found.slice(ordinal, ordinal + 1)) {
    const end = match.offset + match.length
    while (nodes[first].end <= match.offset) first += 1
    while (nodes[last].end < end) last += 1
    const range = document.createRange()
    range.setStart(nodes[first].node, match.offset - nodes[first].end + nodes[first].node.length)
    range.setEnd(nodes[last].node, end - nodes[last].end + nodes[last].node.length)
    ranges.push(range)
  }
  return ranges
}

/**
 * The place of a surface's match among those it renders. A limited output renders only part of its
 * text, with the selected match in it; it says how many matches it has and where that one shows.
 */
export function renderedOrdinal(surface: Element, query: string, ordinal: number): number {
  const outputs = surface.querySelectorAll<HTMLElement>('[data-search-total]')
  if (!outputs.length) return ordinal
  const ranges = findRenderedMatchRanges(surface, query)
  let left = ordinal, rendered = 0
  for (const output of outputs) {
    const inside = ranges.map(range => output.contains(range.startContainer))
    const first = inside.indexOf(true)
    const start = first >= 0 ? first : ranges.filter(range => output.compareDocumentPosition(range.startContainer) & Node.DOCUMENT_POSITION_PRECEDING).length
    if (left < start - rendered) return rendered + left
    left -= start - rendered
    const total = Number(output.dataset.searchTotal)
    if (left < total) return start + Number(output.dataset.searchShownOrdinal ?? left)
    left -= total
    rendered = start + inside.filter(Boolean).length
  }
  return rendered + left
}

/** The rendered text of an output with each piece's offset in the whole text, until `visit` returns
 * true. `[data-text-start]` marks rendered text with its offset; a line break is a character. */
function walkOutput(output: Element, visit: (node: Text, offset: number) => boolean | void) {
  const walker = document.createTreeWalker(output, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT)
  let holder: Element | null = null, offset = 0
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const lineBreak = node instanceof HTMLBRElement
    if (!lineBreak && !(node instanceof Text) || node.parentElement!.closest('[data-search-exclude]')) continue
    const text = node.parentElement!.closest<HTMLElement>('[data-text-start]')
    if (!text) continue
    if (text !== holder) { holder = text; offset = Number(text.dataset.textStart) }
    if (lineBreak) { offset += 1; continue }
    if (visit(node as Text, offset)) return
    offset += (node as Text).length
  }
}

/** Where a rendered character is in the output's whole text. */
export function outputOffset(output: Element, node: Text, index: number): number | null {
  let found: number | null = null
  walkOutput(output, (text, offset) => { if (text === node) found = offset + index; return text === node })
  return found
}

/** The rendered character at an offset of the whole text; null when the output leaves it out. */
export function outputPlace(output: Element, offset: number): { node: Text; index: number } | null {
  let place: { node: Text; index: number } | null = null
  walkOutput(output, (node, start) => {
    if (offset >= start && offset < start + node.length) place = { node, index: offset - start }
    return !!place || start > offset
  })
  return place
}

/** Reads the viewport top of many characters of an output, by their offset in its whole text. */
export function outputTops(output: Element): (offset: number) => number | null {
  const nodes: Array<{ node: Text; start: number }> = []
  walkOutput(output, (node, start) => { nodes.push({ node, start }) })
  const range = document.createRange()
  return offset => {
    let low = 0, high = nodes.length - 1
    while (low < high) {
      const middle = (low + high + 1) >> 1
      if (nodes[middle].start <= offset) low = middle
      else high = middle - 1
    }
    const found = nodes[low]
    if (!found || offset < found.start || offset >= found.start + found.node.length) return null
    range.setStart(found.node, offset - found.start)
    range.setEnd(found.node, offset - found.start + 1)
    return range.getClientRects()[0]?.top ?? null
  }
}

/** The viewport top of that character's line. */
export function outputPlaceTop(output: Element, offset: number): number | null {
  const place = outputPlace(output, offset)
  if (!place) return null
  const range = document.createRange()
  range.setStart(place.node, place.index)
  range.setEnd(place.node, place.index + 1)
  return range.getClientRects()[0]?.top ?? null
}
