// Where the reader is in the conversation, measured in its content rather than on screen, so
// scrolling doesn't change it: a difference is always layout above the reader. It can be made up
// while a wheel, trackpad or touch scroll is still moving, without knowing how far that has got.

export interface MeasuredRow { element: HTMLElement; messageKey: string; top: number; bottom: number }

interface HeldElement { element: Element; y: number; row: boolean }
/** Elements at the top of the view, the best first; the others stand in once it is gone. */
export type ReadingPlace = HeldElement[]

const contentTop = (scroller: HTMLElement) => scroller.getBoundingClientRect().top - scroller.scrollTop

/** The block at the top edge of the view, as far inside `element` as there is one. `image`: only an
 * image is there, and it grows down over the text the reader sees when it loads. */
function blockAt(element: Element, viewTop: number): { element: Element; top: number } | 'image' | null {
  let image = false
  for (const child of element.children) {
    const { top, bottom, height } = child.getBoundingClientRect()
    if (!height || bottom <= viewTop) continue
    const { position } = getComputedStyle(child)
    if (position !== 'static' && position !== 'relative') continue
    if (top >= viewTop) return { element: child, top }
    const inner = child.tagName === 'IMG' ? 'image' : blockAt(child, viewTop)
    if (inner !== 'image') return inner ?? { element: child, top }
    image = true
  }
  return image ? 'image' : null
}

export function holdReadingPlace(scroller: HTMLElement, rows: MeasuredRow[]): ReadingPlace | null {
  const origin = contentTop(scroller)
  const viewTop = origin + scroller.scrollTop
  const first = rows.findIndex(row => row.bottom > viewTop)
  // Below the last row (a long reply being streamed) the row above it is held.
  const near = first < 0 ? rows.slice(-1) : [...rows.slice(first, first + 4), ...rows.slice(Math.max(0, first - 1), first)]
  if (!near.length) return null
  const place: ReadingPlace = near.map(row => ({ element: row.element, y: row.top - origin, row: true }))
  if (first >= 0 && near[0].top < viewTop) {
    const inner = blockAt(near[0].element, viewTop)
    if (inner === 'image') { if (rows[first + 1]) place.unshift(...place.splice(1, 1)) }
    else if (inner) place.unshift({ element: inner.element, y: inner.top - origin, row: false })
  }
  return place
}

/** How far layout above the reader has moved the place since it was held or last settled here. */
export function readingPlaceChange(scroller: HTMLElement, place: ReadingPlace, rowsOnly: boolean): number {
  if (!scroller.clientHeight) return 0
  const origin = contentTop(scroller)
  const held = place.find(({ element, row }) => (row || !rowsOnly) && scroller.contains(element) && element.getClientRects().length > 0)
  if (!held) return 0
  const change = held.element.getBoundingClientRect().top - origin - held.y
  // Safari reports whole pixels for scrollTop.
  if (Math.abs(change) < 1) return 0
  for (const item of place) item.y = item.element.getBoundingClientRect().top - origin
  return change
}
