// The WebUI as an iPhone or iPad home-screen app has no tabs and no downloads: a download's
// attachment replaces the app itself with a file page that has no way back, and a page of this
// origin opens over the app without any button. Both go through here instead.
/** Installed iOS home-screen web app; ordinary Safari tabs and other platforms report no `navigator.standalone`. */
export const isIosApp = () => typeof navigator !== 'undefined' && 'standalone' in navigator && navigator.standalone === true

/** The whole file is in the page's memory until it is shared. */
export const SHARE_LIMIT_BYTES = 200 * 1024 * 1024

export type FileShare =
  | { phase: 'loading'; name: string; received: number; total?: number }
  | { phase: 'ready'; name: string; file: File }
  | { phase: 'failed'; name: string; reason: 'tooLarge' | 'unavailable' | 'unsupported' }

let current: FileShare | null = null
let request: AbortController | null = null
const listeners = new Set<() => void>()
const publish = (next: FileShare | null) => { current = next; listeners.forEach(listener => listener()) }
export const readFileShare = () => current
export const subscribeFileShare = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

const nameFrom = (response: Response, url: string) => {
  const disposition = response.headers.get('content-disposition') ?? ''
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1]
  try { if (encoded) return decodeURIComponent(encoded) } catch { /* not encoded after all */ }
  const plain = /filename="?([^";]+)"?/i.exec(disposition)?.[1]
  if (plain) return plain
  try { return decodeURIComponent(new URL(url, window.location.href).pathname.split('/').pop() || '') || 'download' } catch { return 'download' }
}

async function readBlob(url: string, name: string | undefined, signal: AbortSignal): Promise<{ name: string; blob: Blob } | 'tooLarge'> {
  const response = await fetch(url, { credentials: 'same-origin', signal })
  if (!response.ok) throw new Error(`Download answered ${response.status}`)
  const fileName = name || nameFrom(response, url)
  const total = Number(response.headers.get('content-length')) || undefined
  if (total && total > SHARE_LIMIT_BYTES) return 'tooLarge'
  const type = response.headers.get('content-type') ?? ''
  if (!response.body) return { name: fileName, blob: await response.blob() }
  const reader = response.body.getReader(), chunks: BlobPart[] = []
  let received = 0, shown = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    received += value.byteLength
    if (received > SHARE_LIMIT_BYTES) { void reader.cancel(); return 'tooLarge' }
    chunks.push(value)
    if (performance.now() - shown > 200) { shown = performance.now(); publish({ phase: 'loading', name: fileName, received, total }) }
  }
  return { name: fileName, blob: new Blob(chunks, { type }) }
}

/**
 * Hands a file to the system's share sheet, which has Save to Files and, for a picture, Save Image.
 * iOS opens it only within about five seconds of a tap, so a file that took longer waits behind a
 * button (`FileShareDialog`). Dismissing the sheet ends it.
 */
export async function shareDownload(source: string | Blob, name?: string): Promise<void> {
  request?.abort()
  const controller = request = new AbortController()
  const fallback = name || 'download'
  publish({ phase: 'loading', name: fallback, received: 0 })
  try {
    const loaded = typeof source === 'string' ? await readBlob(source, name, controller.signal) : { name: fallback, blob: source }
    if (controller.signal.aborted) return
    if (loaded === 'tooLarge') { publish({ phase: 'failed', name: fallback, reason: 'tooLarge' }); return }
    await shareFile(new File([loaded.blob], loaded.name, { type: loaded.blob.type }))
  } catch {
    if (!controller.signal.aborted) publish({ phase: 'failed', name: fallback, reason: 'unavailable' })
  } finally {
    if (request === controller) request = null
  }
}

/** Opens the share sheet for a file that is ready; inside a tap's handler it always may. */
export async function shareFile(file: File): Promise<void> {
  if (!navigator.canShare?.({ files: [file] })) { publish({ phase: 'failed', name: file.name, reason: 'unsupported' }); return }
  try {
    const sharing = navigator.share({ files: [file] })
    publish(null)
    await sharing
  } catch (error) {
    const reason = error instanceof DOMException ? error.name : ''
    if (reason === 'NotAllowedError') publish({ phase: 'ready', name: file.name, file })
    else if (reason !== 'AbortError') publish({ phase: 'failed', name: file.name, reason: 'unsupported' })
  }
}

export function closeFileShare() {
  request?.abort()
  request = null
  publish(null)
}

/** A frame around a page of this origin: iOS gives a document outside the app, such as a blob, its bar with Done. */
const framed = (url: string) => {
  const frame = document.createElement('iframe')
  frame.src = new URL(url, window.location.href).toString()
  return URL.createObjectURL(new Blob(['<!doctype html><meta name="viewport" content="width=device-width"><style>html,body{margin:0;height:100%}iframe{display:block;border:0;width:100%;height:100%}</style>' + frame.outerHTML], { type: 'text/html' }))
}

/** Opens a page of this origin in a new window, which in the iOS app has a way back. Call it from a click. */
export function openPageWindow(url: string): void {
  window.open(isIosApp() ? framed(url) : url, '_blank', 'noopener,noreferrer')
}

/** Opens a file's raw view. iOS shows only the first page of a PDF inside a frame, so that one opens as itself. */
export function openRawFile(url: string, name: string): void {
  if (!isIosApp() || !/\.pdf$/i.test(name)) { openPageWindow(url); return }
  const opened = window.open('', '_blank')
  void fetch(url, { credentials: 'same-origin' }).then(async response => {
    const blob = await response.blob()
    opened?.location.replace(response.ok && blob.type === 'application/pdf' ? URL.createObjectURL(blob) : framed(url))
  }).catch(() => opened?.close())
}
