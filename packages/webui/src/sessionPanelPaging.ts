// Later pages of a Session panel list whose first window the panel keeps current on its own.
import { useEffect, useRef, useState } from 'react'

/** One page after the first window: its rows, and whether the server holds rows after them. */
export interface LaterPage<T> {
  rows: T[]
  more: boolean
  /** The server stopped at its read limit: `more` stands, and this read ends here. */
  partial?: boolean
}

/** Reads pages from `offset` until `enough` holds for the rows read or the server has no more. */
async function readFrom<T>(readPage: (offset: number) => Promise<LaterPage<T>>, offset: number, enough: (rows: T[]) => boolean): Promise<LaterPage<T>> {
  const rows: T[] = []
  for (;;) {
    const page = await readPage(offset + rows.length)
    rows.push(...page.rows)
    if (page.partial) return { rows, more: page.more }
    if (!page.rows.length || !page.more || enough(rows)) return { rows, more: page.more && page.rows.length > 0 }
  }
}

/**
 * The pages a list read after its first window. They belong to the window they followed: when
 * its membership changes, rows have shifted across the boundary, so `windowChanged` reads the
 * pages read so far again from the new boundary while the old ones stay, and a response for an
 * older window is dropped. A failed re-read keeps the old rows and marks them stale: `hasMore`
 * stays true and the next `loadMore` reads from the boundary again. `busy` holds while any read is
 * in flight, whether it lands, fails or is dropped.
 */
export class LaterPages<T> {
  rows: T[] = []
  private more: boolean | null = null
  private stale = false
  private inflight = 0
  private generation = 0

  constructor(
    private readPage: (offset: number) => Promise<LaterPage<T>>,
    private windowSize: number,
    private onChange: () => void = () => {},
  ) {}

  /** The reader, first window size and listener of the current render. */
  update(readPage: (offset: number) => Promise<LaterPage<T>>, windowSize: number, onChange = this.onChange) {
    this.readPage = readPage
    this.windowSize = windowSize
    this.onChange = onChange
  }

  get busy() { return this.inflight > 0 }
  /** Whether the server holds rows after those read; null before any page was read. */
  get hasMore(): boolean | null { return this.stale ? true : this.more }

  private async run<R>(work: () => Promise<R>): Promise<R> {
    this.inflight += 1
    this.onChange()
    try { return await work() } finally {
      this.inflight -= 1
      this.onChange()
    }
  }

  /** The first window's membership changed: read the later pages again from its new boundary. */
  async windowChanged(): Promise<void> {
    const mine = ++this.generation
    const count = this.rows.length
    if (!count) return
    await this.run(async () => {
      try {
        const result = await readFrom(this.readPage, this.windowSize, rows => rows.length >= count)
        if (mine !== this.generation) return
        this.rows = result.rows
        this.more = result.more
        this.stale = false
      } catch {
        if (mine === this.generation) this.stale = true
      }
    })
  }

  /**
   * Reads further pages until `enough` holds for all the later rows (those already read and the
   * new ones), and resolves to whether the read landed; nothing changes when it fails or a newer
   * window made it stale. Stale rows are read again from the boundary first.
   */
  async loadMore(enough: (rows: T[]) => boolean): Promise<boolean> {
    const mine = this.generation
    const stale = this.stale
    const start = stale ? [] : this.rows
    const previous = this.rows.length
    return this.run(async () => {
      try {
        const result = await readFrom(this.readPage, this.windowSize + start.length, rows => rows.length >= previous - start.length && enough([...start, ...rows]))
        if (mine !== this.generation) return false
        this.rows = [...start, ...result.rows]
        this.more = result.more
        this.stale = false
        return true
      } catch {
        return false
      }
    })
  }
}

/**
 * `LaterPages` for a list whose first window has `windowSize` rows with membership `windowKey`;
 * the component re-renders when its state changes. The pages stay in `kept` under `id`; a list
 * that comes back shows them and reads them again.
 */
export function useLaterPages<T>(kept: Record<string, LaterPages<T>>, id: string, windowKey: string, windowSize: number, readPage: (offset: number) => Promise<LaterPage<T>>) {
  const [, setTick] = useState(0)
  const notify = useRef(() => setTick(value => value + 1))
  const pages = useRef<LaterPages<T> | null>(null)
  pages.current ??= kept[id] ??= new LaterPages<T>(readPage, windowSize)
  pages.current.update(readPage, windowSize, notify.current)
  // Does nothing for a list that has read no later page yet.
  useEffect(() => { void pages.current!.windowChanged() }, [windowKey])
  return pages.current
}
