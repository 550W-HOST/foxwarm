// Later pages of a Session panel list whose first window the panel keeps current on its own.
import { useCallback, useEffect, useRef, useState } from 'react'

/** One page after the first window: its rows, and whether the server holds rows after them. */
export interface LaterPage<T> { rows: T[]; more: boolean }

/** Reads pages from `offset` until `enough` holds for the rows read or the server has no more. */
async function readFrom<T>(readPage: (offset: number) => Promise<LaterPage<T>>, offset: number, enough: (rows: T[]) => boolean): Promise<LaterPage<T>> {
  const rows: T[] = []
  for (;;) {
    const page = await readPage(offset + rows.length)
    rows.push(...page.rows)
    if (!page.rows.length || !page.more || enough(rows)) return { rows, more: page.more && page.rows.length > 0 }
  }
}

/**
 * The pages a list read after its first window (`windowSize` rows, whose membership is
 * `windowKey`). They belong to the window they followed: when its membership changes, rows have
 * shifted across the boundary, so the pages read so far are read again from the new boundary while
 * the old ones stay on screen, and a response for an older window is dropped. `more` is the
 * server's answer for the last page, null before any page was read. `loadMore` resolves to
 * whether the read succeeded; nothing changes when it fails.
 */
export function useLaterPages<T>(windowKey: string, windowSize: number, readPage: (offset: number) => Promise<LaterPage<T>>) {
  const [pages, setPages] = useState<{ rows: T[]; more: boolean | null }>({ rows: [], more: null })
  const [busy, setBusy] = useState(false)
  const generation = useRef(0)
  const readRef = useRef(readPage)
  readRef.current = readPage
  const pagesRef = useRef(pages)
  pagesRef.current = pages
  const sizeRef = useRef(windowSize)
  sizeRef.current = windowSize

  useEffect(() => {
    const mine = ++generation.current
    const count = pagesRef.current.rows.length
    if (!count) return
    setBusy(true)
    readFrom(readRef.current, sizeRef.current, rows => rows.length >= count)
      .then(result => { if (generation.current === mine) setPages(result) })
      .catch(() => { /* the old pages stay until the next change */ })
      .finally(() => { if (generation.current === mine) setBusy(false) })
  }, [windowKey])

  const loadMore = useCallback(async (enough: (rows: T[]) => boolean): Promise<boolean> => {
    const mine = generation.current
    const start = pagesRef.current.rows
    setBusy(true)
    try {
      const result = await readFrom(readRef.current, sizeRef.current + start.length, rows => enough([...start, ...rows]))
      if (generation.current !== mine) return false
      setPages({ rows: [...start, ...result.rows], more: result.more })
      return true
    } catch {
      return false
    } finally {
      if (generation.current === mine) setBusy(false)
    }
  }, [])

  return { rows: pages.rows, more: pages.more, busy, loadMore }
}
