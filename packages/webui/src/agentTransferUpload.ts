// The import upload: hashes 1 MiB slices of the chosen file in a worker, creates the import with
// the ordered digest list, sends the missing parts one at a time and seals the upload. State lives
// at module level, so an upload keeps going while Setup shows another tab or is closed. After a
// reload the same file can be chosen again; its digests must match the job's before any part is sent.
import { useSyncExternalStore } from 'react'
import { TransferError, newRequestId, transfersApi, withRetry, type TransferJob } from './agentTransfers'
import { importApi, PART_SIZE } from './agentTransferImport'

export type UploadPhase = 'idle' | 'hashing' | 'uploading' | 'sealing' | 'stopped' | 'mismatch'

export type UploadState = {
  phase: UploadPhase
  jobId: string | null
  fileName: string | null
  /** File size in bytes. */
  bytes: number
  /** Bytes hashed so far while preparing. */
  hashed: number
  /** Bytes the server has acknowledged. */
  sent: number
  /** When a transient failure pauses the upload, the time of the next attempt. */
  waitingUntil: number | null
  error: unknown
}

const IDLE: UploadState = { phase: 'idle', jobId: null, fileName: null, bytes: 0, hashed: 0, sent: 0, waitingUntil: null, error: null }
let state: UploadState = IDLE
const listeners = new Set<() => void>()
let controller: AbortController | null = null
// The file of this page's upload, already matched to its job, so Continue needs no new choice.
let matched: { jobId: string; file: File } | null = null

function update(patch: Partial<UploadState>) {
  state = { ...state, ...patch }
  for (const listener of [...listeners]) listener()
}

export const useUploadState = (): UploadState =>
  useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener) } }, () => state)

export const uploadState = () => state

// The file name of an upload started in this browser, so a resumed upload can name it.
const HINT_KEY = 'foxwarm_agent_transfer_upload_v1'
type UploadHint = { jobId: string; name: string; size: number }
export function uploadHint(jobId: string): UploadHint | null {
  try {
    const hint = JSON.parse(localStorage.getItem(HINT_KEY) || 'null') as UploadHint | null
    return hint?.jobId === jobId && typeof hint.name === 'string' ? hint : null
  } catch {
    return null
  }
}
function rememberHint(hint: UploadHint | null) {
  try {
    if (hint) localStorage.setItem(HINT_KEY, JSON.stringify(hint))
    else localStorage.removeItem(HINT_KEY)
  } catch { /* Storage is optional; a resumed upload then shows only the size. */ }
}

// The worker is inline so it needs no separate asset: it hashes consecutive slices of the file
// and reports progress after each one.
const HASH_WORKER = `self.onmessage = async (event) => {
  const { file, partSize } = event.data
  const hashes = []
  try {
    for (let start = 0; start < file.size; start += partSize) {
      const end = Math.min(file.size, start + partSize)
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await file.slice(start, end).arrayBuffer()))
      let hex = ''
      for (const byte of digest) hex += byte.toString(16).padStart(2, '0')
      hashes.push(hex)
      self.postMessage({ type: 'progress', hashed: end })
    }
    self.postMessage({ type: 'done', hashes })
  } catch (error) {
    self.postMessage({ type: 'error', message: String((error && error.message) || error) })
  }
}`

function hashParts(file: File, signal: AbortSignal, onProgress: (hashed: number) => void): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(new Blob([HASH_WORKER], { type: 'text/javascript' }))
    const worker = new Worker(url)
    const finish = () => { worker.terminate(); URL.revokeObjectURL(url) }
    signal.addEventListener('abort', () => { finish(); reject(signal.reason) }, { once: true })
    worker.onmessage = (event: MessageEvent<{ type: string; hashed?: number; hashes?: string[]; message?: string }>) => {
      if (event.data.type === 'progress') onProgress(event.data.hashed || 0)
      else if (event.data.type === 'done') { finish(); resolve(event.data.hashes || []) }
      else { finish(); reject(new Error(event.data.message || 'hash failed')) }
    }
    worker.onerror = event => { finish(); reject(new Error(event.message || 'hash failed')) }
    worker.postMessage({ file, partSize: PART_SIZE })
  })
}

const acknowledged = (job: TransferJob, size: number) => {
  const missing = job.missingParts || []
  const count = Math.ceil(size / PART_SIZE)
  // Only the last part can be short.
  const missingBytes = missing.reduce((total, index) => total + (index === count - 1 ? size - index * PART_SIZE : PART_SIZE), 0)
  return size - missingBytes
}

/** Sends the parts the server still misses, then seals the upload so validation starts. */
async function sendParts(job: TransferJob, file: File, signal: AbortSignal) {
  const onWait = (until: number | null) => update({ waitingUntil: until })
  let current = job
  update({ phase: 'uploading', sent: acknowledged(current, file.size) })
  // A part can be lost between acknowledgement and the next read only if the server drops it; read again until none are missing.
  for (let round = 0; round < 3 && current.state === 'receiving' && current.missingParts?.length; round += 1) {
    for (const index of current.missingParts) {
      const part = file.slice(index * PART_SIZE, Math.min(file.size, (index + 1) * PART_SIZE))
      // One part at a time: each PUT is idempotent, so a lost reply is simply sent again.
      await withRetry(() => importApi.putPart(current.id, index, part, signal), { signal, onWait, attempts: 10 })
      update({ sent: Math.min(file.size, state.sent + part.size) })
    }
    current = await withRetry(() => transfersApi.get(current.id), { signal, onWait })
  }
  if (current.state === 'receiving') {
    update({ phase: 'sealing' })
    await withRetry(() => importApi.plan(current.id), { signal, onWait })
  }
}

async function run(work: (signal: AbortSignal) => Promise<void>) {
  controller?.abort()
  const own = new AbortController()
  controller = own
  try {
    await work(own.signal)
    if (controller === own) { state = IDLE; update({}) }
  } catch (error) {
    if (own.signal.aborted) return
    if (error instanceof TransferError && error.code === 'part_conflict') update({ phase: 'mismatch', error, waitingUntil: null })
    else update({ phase: 'stopped', error, waitingUntil: null })
  } finally {
    if (controller === own) controller = null
  }
}

/** Starts a new import from a chosen file. Resolves when the upload has been sealed or stopped. */
export function startUpload(file: File, onCreated: (job: TransferJob) => void): Promise<void> {
  return run(async signal => {
    update({ ...IDLE, phase: 'hashing', fileName: file.name, bytes: file.size })
    const partSha256 = await hashParts(file, signal, hashed => update({ hashed }))
    const requestId = newRequestId()
    const job = await withRetry(() => importApi.create({ requestId, bytes: file.size, partSha256 }), { signal, onWait: until => update({ waitingUntil: until }) })
    rememberHint({ jobId: job.id, name: file.name, size: file.size })
    matched = { jobId: job.id, file }
    update({ jobId: job.id })
    onCreated(job)
    await sendParts(job, file, signal)
  })
}

/**
 * Continues the upload of `job` from a file chosen again, after comparing its size and every
 * slice digest with the job's list. A different file stops with `mismatch` and sends nothing.
 */
export function resumeUpload(job: TransferJob, file: File): Promise<void> {
  return run(async signal => {
    update({ ...IDLE, phase: 'hashing', jobId: job.id, fileName: file.name, bytes: file.size })
    // A different file is refused like the server refuses a conflicting part, before anything is sent.
    if (file.size !== job.bytes) throw new TransferError(409, 'part_conflict')
    const partSha256 = await hashParts(file, signal, hashed => update({ hashed }))
    const expected = job.partSha256 || []
    if (partSha256.length !== expected.length || partSha256.some((hash, index) => hash !== expected[index])) throw new TransferError(409, 'part_conflict')
    rememberHint({ jobId: job.id, name: file.name, size: file.size })
    matched = { jobId: job.id, file }
    const current = await withRetry(() => transfersApi.get(job.id), { signal })
    await sendParts(current, file, signal)
  })
}

/** Whether this page still holds the file of `jobId`, so a stopped upload can continue at once. */
export const canContinue = (jobId: string) => matched?.jobId === jobId

/** Continues a stopped upload with the file this page already matched to the job. */
export function continueUpload(jobId: string): Promise<void> {
  const file = matched?.jobId === jobId ? matched.file : null
  if (!file) return Promise.resolve()
  return run(async signal => {
    update({ ...IDLE, phase: 'uploading', jobId, fileName: file.name, bytes: file.size })
    const current = await withRetry(() => transfersApi.get(jobId), { signal })
    await sendParts(current, file, signal)
  })
}

/** Stops this browser's upload loop, for example before the import is cancelled. */
export function stopUpload() {
  controller?.abort()
  controller = null
  state = IDLE
  update({})
}

/** Forgets the stopped state once its job is no longer shown. */
export function clearUpload(jobId?: string) {
  if (jobId && state.jobId !== jobId) return
  if (controller) return
  state = IDLE
  update({})
  if (jobId) {
    rememberHint(null)
    if (matched?.jobId === jobId) matched = null
  }
}
