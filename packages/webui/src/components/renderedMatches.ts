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
 * text, with the selected match in it, and says where that match is.
 */
export function renderedOrdinal(surface: Element, ordinal: number): number {
  const shown = surface.querySelector<HTMLElement>('[data-search-shown-ordinal]')?.dataset.searchShownOrdinal
  return shown === undefined ? ordinal : Number(shown)
}
