// The browser log: a bounded ring of entries in memory, mirrored to IndexedDB in batches so it
// survives a reload. Part of the inline startup script, so it imports only format.ts.
import { cleanMessage } from './format'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'
export type LogEntry = { t: number; l: LogLevel; s: string; m: string; n: number }
/** Entries of one page load. `owner` is '' until the page knows who is signed in. */
export type LogChunk = { id: string; page: string; kind: string; owner: string; last: number; bytes: number; entries: LogEntry[] }

export type RecorderOptions = {
  kind: string
  page?: string
  maxBytes?: number
  chunkBytes?: number
  flushMs?: number
  indexedDB?: IDBFactory | null
  database?: string
  /** Values that must never be stored, read at most every few seconds. */
  knownSecrets?: () => string[]
  channel?: Pick<BroadcastChannel, 'postMessage' | 'onmessage'> | null
}

export type BrowserLog = ReturnType<typeof createRecorder>

export const DATABASE = 'foxwarm-browser-log'
const STORE = 'chunks'
/** Deployments under different paths of one origin keep separate logs; the path is read as config.ts reads it. */
export const storageName = (pathname: string) => DATABASE + pathname.replace(/\/preview-enter$/, '').replace(/\/+$/, '')
export const entryBytes = (entry: LogEntry) => entry.m.length + entry.s.length + 40

/** Entries in arrival order within a byte limit; the oldest are dropped first. */
export class LogRing {
  private items: LogEntry[] = []
  private start = 0
  bytes = 0
  constructor(readonly maxBytes: number) {}
  push(entry: LogEntry) {
    this.items.push(entry)
    this.bytes += entryBytes(entry)
    while (this.bytes > this.maxBytes && this.start < this.items.length - 1) this.bytes -= entryBytes(this.items[this.start++])
    if (this.start > 1024 && this.start * 2 > this.items.length) {
      this.items = this.items.slice(this.start)
      this.start = 0
    }
  }
  values() { return this.items.slice(this.start) }
  clear() { this.items = []; this.start = 0; this.bytes = 0 }
}

export function createRecorder(options: RecorderOptions) {
  const maxBytes = options.maxBytes ?? 4 * 1024 * 1024
  const chunkBytes = options.chunkBytes ?? 64 * 1024
  const flushMs = options.flushMs ?? 1000
  const page = options.page ?? Math.random().toString(36).slice(2, 6).padEnd(4, '0')
  const ring = new LogRing(maxBytes)
  const listeners = new Set<(cleared: boolean) => void>()
  // Entries the database has confirmed; the others are read from memory.
  const saved = new WeakSet<LogEntry>()
  let owner = ''
  let sequence = 0
  let chunkSequence = 0
  let pending: LogEntry[] = []
  let open: LogChunk | null = null
  let database: IDBDatabase | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let urgent = false
  let closed = false
  let memoryOnly = !options.indexedDB
  let secrets: string[] = []
  let secretsRead = 0

  const notify = (cleared = false) => { for (const listener of listeners) try { listener(cleared) } catch { /* A viewer's failure stays there. */ } }

  const ready = new Promise<void>(resolve => {
    try {
      const factory = options.indexedDB
      const unavailable = () => { memoryOnly = true; pending = []; resolve() }
      if (!factory) return unavailable()
      const request = factory.open(options.database ?? DATABASE, 1)
      request.onupgradeneeded = () => {
        // The index lets trimming read each chunk's age and size without loading its entries.
        request.result.createObjectStore(STORE, { keyPath: 'id' }).createIndex('age', ['last', 'bytes'])
      }
      request.onsuccess = () => {
        database = request.result
        database.onversionchange = () => { database?.close(); database = null }
        resolve()
        trim()
        flush()
      }
      request.onerror = unavailable
      request.onblocked = unavailable
    } catch { memoryOnly = true; resolve() }
  })

  function transaction(mode: IDBTransactionMode, run: (store: IDBObjectStore) => void): Promise<boolean> {
    return new Promise(resolve => {
      try {
        if (!database) return resolve(false)
        const active = database.transaction(STORE, mode)
        active.oncomplete = () => resolve(true)
        active.onabort = active.onerror = () => resolve(false)
        run(active.objectStore(STORE))
      } catch { resolve(false) }
    })
  }

  /** Writes what is waiting. The transaction starts before this returns, so pagehide can use it. */
  function flush(): Promise<unknown> {
    if (timer !== null) { clearTimeout(timer); timer = null }
    urgent = false
    if (!database || !pending.length || closed) return Promise.resolve()
    const writes: LogChunk[] = []
    let sealed = false
    for (const entry of pending) {
      open ??= { id: `${page}-${Date.now().toString(36)}-${chunkSequence++}`, page, kind: options.kind, owner, last: 0, bytes: 0, entries: [] }
      open.entries.push(entry)
      open.bytes += entryBytes(entry)
      open.last = entry.t
      if (open.bytes >= chunkBytes) { writes.push(open); open = null; sealed = true }
    }
    if (open) writes.push(open)
    pending = []
    const done = transaction('readwrite', store => { for (const chunk of writes) store.put(chunk) })
    if (sealed) trim()
    return done.then(written => {
      if (written) for (const chunk of writes) for (const entry of chunk.entries) saved.add(entry)
      try { options.channel?.postMessage({ type: 'written' }) } catch { /* Other tabs are optional. */ }
    })
  }

  /** Keeps the stored chunks of all pages within the limit, dropping the least recently written. */
  function trim() {
    void transaction('readwrite', store => {
      const chunks: Array<{ id: IDBValidKey; bytes: number }> = []
      const cursor = store.index('age').openKeyCursor()
      cursor.onsuccess = () => {
        const current = cursor.result
        if (current) {
          chunks.push({ id: current.primaryKey, bytes: (current.key as [number, number])[1] })
          current.continue()
          return
        }
        let total = chunks.reduce((sum, chunk) => sum + chunk.bytes, 0)
        for (let index = 0; total > maxBytes && index < chunks.length - 1; index++) {
          total -= chunks[index].bytes
          store.delete(chunks[index].id)
        }
      }
    })
  }

  function schedule(now: boolean) {
    if (!database || closed) return
    if (now) {
      if (!urgent) { urgent = true; queueMicrotask(() => { void flush() }) }
    } else if (timer === null) timer = setTimeout(() => { void flush() }, flushMs)
  }

  function record(level: LogLevel, source: string, message: string) {
    try {
      if (closed) return
      const now = Date.now()
      if (options.knownSecrets && now - secretsRead > 5000) {
        secretsRead = now
        secrets = options.knownSecrets()
      }
      const entry: LogEntry = { t: now, l: level, s: source, m: cleanMessage(message, secrets), n: sequence++ }
      ring.push(entry)
      if (!memoryOnly) {
        pending.push(entry)
        // Waiting entries stay bounded while storage is slow to open.
        if (pending.length > 20000) pending = pending.slice(-10000)
        schedule(level === 'error')
      }
      notify()
    } catch { /* Logging never affects the page. */ }
  }

  function forget() {
    ring.clear()
    pending = []
    open = null
  }

  if (options.channel) options.channel.onmessage = (event: MessageEvent) => {
    const message = event.data as { type?: string; stop?: boolean } | null
    const cleared = message?.type === 'cleared'
    if (cleared) {
      forget()
      // Another page signed out: this one records nothing more as that account.
      if (message.stop) closed = true
    }
    notify(cleared)
  }

  /** Says who is signed in: what another account left is deleted and never shown. */
  function setOwner(next: string) {
    if (next === owner) return
    owner = next
    if (open) open.owner = next
    void ready.then(() => {
      void flush()
      return transaction('readwrite', store => {
        const cursor = store.openCursor()
        cursor.onsuccess = () => {
          const current = cursor.result
          if (!current) return
          const chunk = current.value as LogChunk
          if (chunk.owner && chunk.owner !== next) current.delete()
          else if (!chunk.owner && chunk.page === page) current.update({ ...chunk, owner: next })
          current.continue()
        }
      })
    }).then(() => notify())
  }

  /** Everything this account may see, one chunk or more per page load. */
  async function read(): Promise<LogChunk[]> {
    await ready
    if (closed) return []
    await flush()
    let stored: LogChunk[] | null = null
    const ok = await transaction('readonly', store => {
      const request = store.getAll()
      request.onsuccess = () => { stored = request.result as LogChunk[] }
    })
    const chunks = ok && stored ? (stored as LogChunk[]).filter(chunk => !chunk.owner || chunk.owner === owner) : null
    // What a failed write left out follows from memory. A chunk written later may hold it already.
    const kept = new Set(chunks?.flatMap(chunk => chunk.page === page ? chunk.entries.map(entry => entry.n) : []))
    const entries = chunks ? ring.values().filter(entry => !saved.has(entry) && !kept.has(entry.n)) : ring.values()
    const memory: LogChunk[] = entries.length ? [{ id: `${page}-memory`, page, kind: options.kind, owner, last: entries[entries.length - 1].t, bytes: entries.reduce((sum, entry) => sum + entryBytes(entry), 0), entries }] : []
    return [...chunks ?? [], ...memory]
  }

  /** Empties the log. `stop` also ends recording, for a page that is signing out. */
  async function clear(stop = false) {
    forget()
    if (stop) closed = true
    await ready
    await transaction('readwrite', store => { store.clear() })
    try { options.channel?.postMessage({ type: 'cleared', stop }) } catch { /* Other tabs are optional. */ }
    notify(true)
  }

  return {
    page,
    record,
    read,
    clear,
    setOwner,
    flush,
    subscribe(listener: (cleared: boolean) => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
}
