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

/** Where a text's character is on screen. `[data-text-start]` marks rendered text with its offset
 * in the output's whole text; null when the output leaves the character out. */
export function outputPlace(output: Element, offset: number): { node: Text; index: number } | null {
  const texts = [...output.querySelectorAll<HTMLElement>('[data-text-start]')].filter(element => Number(element.dataset.textStart) <= offset)
  const text = texts[texts.length - 1]
  if (!text) return null
  let left = offset - Number(text.dataset.textStart)
  const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    if (left < node.length) return { node, index: left }
    left -= node.length
  }
  return null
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
