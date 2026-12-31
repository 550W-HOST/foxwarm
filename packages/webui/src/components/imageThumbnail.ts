import { useSyncExternalStore } from 'react'
import type { MessagePart } from './chatShared'

/**
 * Selects the thumbnail on the blob routes. The same number as `ImageBlobStore.ThumbnailVersion`:
 * thumbnails are cached for a year, so a changed one needs another URL.
 */
const THUMBNAIL_VERSION = 2

/** The display-size version of a stored image; other sources (data and object URLs) are shown as they are. */
export const thumbnailUrl = (part: MessagePart, src: string): string => {
  if (!part.inlineDataRef?.apiPath) return src
  const url = new URL(src, window.location.href)
  url.searchParams.set('thumb', String(THUMBNAIL_VERSION))
  return url.toString()
}

export type ImageSize = { width: number; height: number }

/**
 * Images recorded before `turned` was, that their loaded thumbnail showed to be turned. The size
 * in their reference is the file's, so their boxes are right only after the thumbnail loads.
 */
const foundTurned = new Set<string>()
const foundListeners = new Set<() => void>()
const subscribeFound = (listener: () => void) => { foundListeners.add(listener); return () => { foundListeners.delete(listener) } }
const isFound = (part: MessagePart) => foundTurned.has(part.inlineDataRef?.blobId ?? '')

/** Renders again when an image turns out to be turned. */
export const useTurnedImages = () => useSyncExternalStore(subscribeFound, () => foundTurned.size, () => foundTurned.size)

const recordedSize = (part: MessagePart): ImageSize | null => {
  const { width, height } = part.inlineDataRef ?? {}
  return width && height && width > 0 && height > 0 ? { width, height } : null
}

/** The size of the upright image. */
const imageSize = (part: MessagePart): ImageSize | null => {
  const size = recordedSize(part)
  return size && (part.inlineDataRef?.turned || isFound(part)) ? { width: size.height, height: size.width } : size
}

/** Compares a loaded thumbnail, which is upright, with the size its box was made for. */
export function noteThumbnail(part: MessagePart, { naturalWidth, naturalHeight }: HTMLImageElement) {
  const size = imageSize(part)
  const blobId = part.inlineDataRef?.blobId
  if (!size || !blobId || foundTurned.has(blobId) || (naturalWidth - naturalHeight) * (size.width - size.height) >= 0) return
  foundTurned.add(blobId)
  for (const listener of foundListeners) listener()
}

/**
 * Beyond these proportions an image shown whole is only a line. Its box is filled instead, with
 * the top of a tall image and the left end of a wide one; the viewer has all of it. The server
 * crops such thumbnails the same way (`RasterThumbnail`), which keeps them sharp.
 */
const TALL_LIMIT = 2.5
const TALL_SHOWN = 1.5
const WIDE_LIMIT = 3
/** A box for an image that can't be shown. */
export const UNAVAILABLE_WIDTH = 72

const isTall = ({ width, height }: ImageSize) => height > width * TALL_LIMIT
const isWide = ({ width, height }: ImageSize) => width > height * WIDE_LIMIT

/** Whether the image fills its box, cut off at the end; one too small to fill it is never enlarged. */
export function fillsBox(part: MessagePart, box: ImageSize): boolean {
  const size = imageSize(part)
  return !!size && (isTall(size) && size.width >= box.width || isWide(size) && size.height >= box.height)
}

/**
 * The box of an image on its own, known before it loads so that its row never changes height: the
 * image within the bounds, never enlarged. An image of unknown size gets a box of ordinary shape.
 */
export function imageBox(part: MessagePart, maxWidth = 300, maxHeight = 200): ImageSize {
  const size = imageSize(part)
  if (!size) return { width: Math.round(maxHeight * 4 / 3), height: maxHeight }
  const box = boxOf(size, maxWidth, maxHeight)
  if (!isFound(part)) return box
  // The row already has the height of the box for the recorded size; only the width follows.
  const { height } = boxOf(recordedSize(part)!, maxWidth, maxHeight)
  return { width: boxOf(size, maxWidth, height).width, height }
}

function boxOf(size: ImageSize, maxWidth: number, maxHeight: number): ImageSize {
  if (isTall(size) || isWide(size)) {
    const ratio = isTall(size) ? 1 / TALL_SHOWN : WIDE_LIMIT
    const width = Math.min(maxWidth, maxHeight * ratio, Math.max(24, isTall(size) ? size.width : size.height * ratio))
    return { width: Math.round(width), height: Math.round(width / ratio) }
  }
  const scale = Math.min(1, maxWidth / size.width, maxHeight / size.height)
  // A thin strip or an icon still needs room to be seen and pressed.
  return { width: Math.max(24, Math.round(size.width * scale)), height: Math.max(24, Math.round(size.height * scale)) }
}

export const STRIP_GAP = 6
const STRIP_MIN_WIDTH = 44

/** An image's width in a row of the given height. */
export function stripTileWidth(part: MessagePart, height: number): number {
  const size = imageSize(part)
  if (!size) return Math.round(height * 4 / 3)
  if (isTall(size) && size.width >= height / TALL_SHOWN) return Math.max(STRIP_MIN_WIDTH, Math.round(height / TALL_SHOWN))
  return Math.round(Math.min(height * WIDE_LIMIT, Math.max(STRIP_MIN_WIDTH, size.width * Math.min(1, height / size.height))))
}

/** How many tiles fit in a row, leaving room for the "+N" tile when some don't; at least one. */
export function stripFit(widths: readonly number[], available: number, more: number): number {
  let used = 0
  let fitting = 0
  for (const [index, width] of widths.entries()) {
    used += width + (index ? STRIP_GAP : 0)
    if (used + STRIP_GAP + more <= available) fitting = index + 1
  }
  return used <= available ? widths.length : Math.max(1, fitting)
}
