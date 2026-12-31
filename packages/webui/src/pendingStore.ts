import { existingBrowserAuthToken } from './browserAuth'
import { API_BASE_PATH } from './config'
import { retention, type PendingSend } from './pendingSends'

// Origin isolates tenant hosts. The API prefix isolates side-by-side installations;
// the server scope binds the Session lifetime and verified browser identity.
const database = `foxwarm-pending:${API_BASE_PATH}`
const table = 'queues'
interface SavedQueue { scope: string; sessionId: string; owner: string; rows: PendingSend[]; expires: number }
let owner = 'instance'
let verified = false

type Auth = { accountId?: string; identityId?: string }
const ownerOf = (auth: Auth) => auth.accountId ? `account:${auth.accountId}` : auth.identityId ? `identity:${auth.identityId}` : 'instance'

/** The same verified auth payload that owns the browser log, including individual guests. */
export function setPendingOwner(auth: Auth) {
  owner = ownerOf(auth)
  if (!verified && typeof window !== 'undefined') watchLogin()
  verified = true
}

/** Prefix of what this verified login keeps in the browser for this installation; empty while there is none. */
export const ownStorageKey = (key: string) => verified && loginCurrent() ? `${key}:${API_BASE_PATH}:${owner}` : ''

// All tabs share the browser's login. Once another tab signs in as someone else, this page must
// neither show nor send what the first person left: requests would already go out as the other.
let credential = existingBrowserAuthToken()
let asked: string | null | undefined
let replaced = false
let confirming: Promise<void> | undefined
const loginListeners = new Set<() => void>()
/** Runs when this page's login is in doubt and when it is confirmed again. */
export function watchLoginChange(listener: () => void) { loginListeners.add(listener) }
const loginChanged = () => { for (const listener of loginListeners) listener() }

/** Whether requests still go out as the person this page was opened by. False until a new credential is confirmed. */
export function loginCurrent(): boolean {
  if (replaced) return false
  const now = existingBrowserAuthToken()
  if (now === credential) return true
  if (now !== asked) void confirmLogin()
  return false
}

/** `fetch` for what this page's person sends; an upload before it can outlast their login. */
export const ownFetch: typeof fetch = (input, init) => loginCurrent() ? fetch(input, init) : Promise.reject(new TypeError('The browser login changed'))

/** Asks whose the browser's login is now. The same person goes on; anyone else gets a fresh page. */
function confirmLogin(): Promise<void> {
  return confirming ??= (async () => {
    const now = asked = existingBrowserAuthToken()
    try {
      const response = await fetch(`${API_BASE_PATH}/auth/session`, { cache: 'no-store' })
      // Signed out: nothing is anyone's until the next sign-in.
      if (response.status === 401) return
      if (!response.ok) throw new Error()
      if (ownerOf(await response.json()) === owner) credential = now
      else { replaced = true; location.reload() }
      loginChanged()
    } catch { window.setTimeout(() => { if (!loginCurrent()) void confirmLogin() }, 5000) }
    // Another sign-in may have followed while this one was asked about.
  })().finally(() => { confirming = undefined; loginCurrent() })
}

function watchLogin() {
  window.addEventListener('storage', event => {
    if (event.key !== null && event.key !== 'foxwarm_token') return
    if (!loginCurrent()) { loginChanged(); void confirmLogin() }
  })
  // A credential the page can't read is asked about when the page is looked at again.
  const shown = () => { if (!document.hidden && (!loginCurrent() || credential === null)) void confirmLogin() }
  window.addEventListener('focus', shown)
  document.addEventListener('visibilitychange', shown)
}
let connection: Promise<IDBDatabase> | undefined
let channel: BroadcastChannel | undefined
const listeners = new Set<(scope: string) => void>()

export function watchPending(listener: (scope: string) => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function open() {
  if (!connection) {
    if (!channel && typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(database)
      channel.onmessage = event => { for (const listener of listeners) listener(event.data) }
    }
    connection = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(database, 1)
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore(table, { keyPath: 'scope' })
        store.createIndex('expires', 'expires')
      }
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const db = request.result
        db.onversionchange = db.onclose = () => { db.close(); connection = undefined }
        resolve(db)
      }
    }).catch(error => { connection = undefined; throw error })
  }
  return connection
}

/** A queue is normally empty or a few short drafts. One record keeps selection, version
 * checks and replacement atomic across tabs. No network or File handles enter a transaction. */
export async function pendingTransaction(
  sessionId: string, scope: string, change?: (rows: PendingSend[]) => boolean,
): Promise<PendingSend[]> {
  const db = await open()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(table, 'readwrite')
    const store = tx.objectStore(table)
    const now = Date.now()
    const changed = new Set<string>()
    let rows: PendingSend[]
    tx.onabort = () => reject(tx.error)
    tx.oncomplete = () => {
      resolve(rows)
      for (const key of changed) channel?.postMessage(key)
    }
    function write(queue: SavedQueue) {
      changed.add(queue.scope)
      if (!queue.rows.length) store.delete(queue.scope)
      else store.put({ ...queue, expires: Math.min(...queue.rows.map(item => item.createdAt)) + retention })
    }
    const expired = store.index('expires').getAll(IDBKeyRange.upperBound(now))
    expired.onsuccess = () => {
      for (const queue of expired.result as SavedQueue[]) {
        queue.rows = queue.rows.filter(row => row.createdAt + retention > now)
        write(queue)
      }
      const read = store.get(scope)
      read.onsuccess = () => {
        rows = (read.result as SavedQueue | undefined)?.rows ?? []
        if (change?.(rows)) write({ scope, sessionId, owner, rows, expires: 0 })
      }
    }
  })
}

/** Explicit sign-out forgets this login's queues. Session deletion clears its rows
 * even if the composer has unmounted by the time the deletion arrives. */
export async function clearPendingQueues(sessionIds?: string[]) {
  const db = await open()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(table, 'readwrite')
    const store = tx.objectStore(table)
    const read = store.getAll()
    const deleted: string[] = []
    read.onsuccess = () => {
      for (const queue of read.result as SavedQueue[]) {
        if (sessionIds ? !sessionIds.includes(queue.sessionId) : queue.owner !== owner) continue
        deleted.push(queue.scope)
        store.delete(queue.scope)
      }
    }
    tx.onabort = () => reject(tx.error)
    tx.oncomplete = () => {
      for (const key of deleted) {
        channel?.postMessage(key)
        for (const listener of listeners) listener(key)
      }
      resolve()
    }
  })
}
