import { createContext, useLayoutEffect, useMemo, useRef } from 'react'

/**
 * One image the full-screen viewer can switch to. The source that renders the image
 * supplies its URL and MIME type and keeps their ownership; `download` replaces the
 * viewer's default signed image-blob download for sources with their own route.
 */
export type ImageGalleryEntry = {
  key: string
  src: string
  mimeType: string
  title: string
  /** What the image was sent with, shown under the title. */
  caption?: string
  /** Shown in the image's place while `src` loads; needs the size of the original, in either orientation. */
  thumbnail?: string
  width?: number
  height?: number
  download?: (signal: AbortSignal) => Promise<void>
}

/** The image a viewer was opened on: its entry key, and what to show even when the entry is gone. */
export type ImageGalleryOpened = { key: string; image: Omit<ImageGalleryEntry, 'key' | 'download'> }

/**
 * The images a viewer opened inside this scope switches between, in display order.
 * `keyOf` maps an opener's own identity (a message part object or a string key) to
 * its entry key; an opener that isn't in the list keeps a single-image viewer.
 */
export type ImageGallery = {
  entries(): readonly ImageGalleryEntry[]
  keyOf(item: unknown): string | undefined
  subscribe(listener: () => void): () => void
  /**
   * The open viewer, for a gallery that shows it itself (`ImageGalleryViewer`): it stays while the
   * thumbnail that opened it is replaced, folded away or shown in another card.
   */
  opened(): ImageGalleryOpened | null
  open(opened: ImageGalleryOpened | null): void
}

export const ImageGalleryContext = createContext<ImageGallery | null>(null)

const EMPTY: readonly ImageGalleryEntry[] = []

/**
 * A stable store for `ImageGalleryContext`: consumers subscribe only while a viewer is
 * open, so a changed list doesn't re-render every thumbnail. `keys` maps object
 * identities (message parts) to entry keys; string items are their own keys.
 */
export function useImageGalleryStore(entries: readonly ImageGalleryEntry[], keys?: WeakMap<object, string>): ImageGallery {
  const state = useRef({ entries: EMPTY, keys: undefined as WeakMap<object, string> | undefined, opened: null as ImageGalleryOpened | null, listeners: new Set<() => void>() })
  const store = useMemo<ImageGallery>(() => ({
    entries: () => state.current.entries,
    keyOf: item => typeof item === 'string' ? item : item && typeof item === 'object' ? state.current.keys?.get(item) : undefined,
    subscribe: listener => {
      state.current.listeners.add(listener)
      return () => { state.current.listeners.delete(listener) }
    },
    opened: () => state.current.opened,
    open: opened => {
      state.current.opened = opened
      for (const listener of state.current.listeners) listener()
    },
  }), [])
  // Assigned during render so that a viewer mounted in the same commit sees the list.
  state.current.entries = entries
  state.current.keys = keys
  useLayoutEffect(() => {
    for (const listener of state.current.listeners) listener()
  }, [entries, keys])
  return store
}
