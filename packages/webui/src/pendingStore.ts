import { API_BASE_PATH } from './config'
import { retention, type PendingSend } from './pendingSends'

// Origin isolates tenant hosts. The API prefix isolates side-by-side installations;
// the server scope binds the Session lifetime and verified browser identity.
const database = `foxwarm-pending:${API_BASE_PATH}`
const table = 'queues'
interface SavedQueue { scope: string; sessionId: string; owner: string; rows: PendingSend[]; expires: number }
let owner = 'instance'
let verified = false

/** Prefix of what this verified login keeps in the browser for this installation; empty until the login is known. */
export const ownStorageKey = (key: string) => verified ? `${key}:${API_BASE_PATH}:${owner}` : ''

/** The same verified auth payload that owns the browser log, including individual guests. */
export function setPendingOwner(auth: { accountId?: string; identityId?: string }) {
  verified = true
  owner = auth.accountId ? `account:${auth.accountId}` : auth.identityId ? `identity:${auth.identityId}` : 'instance'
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
