import { API_BASE_PATH } from './config'
import { getLocale, type PlainMessageKey } from './i18n'
import { readHostFrame } from './windowFrame'

export type Platform = 'iphone' | 'ipad' | 'android' | 'desktop'
export type PushChoices = { questions: 'all' | 'watched' | 'off'; watched: string[] }
export type PushPreferences = PushChoices & { locale: string; completion: boolean; preview: boolean }
export type PushDevice = { id: string; platform: Platform; updated: number; error?: string }
type Status = { current: PushPreferences | null; devices: PushDevice[]; publicKey: string | null; matches: boolean }
interface Snapshot { id: string | null; current: PushPreferences | null; devices: PushDevice[]; failed: boolean; unreadable?: boolean }
const subscribers = new Set<() => void>()
let snapshot: Snapshot = { id: null, current: null, devices: [], failed: false }
export const pushSnapshot = () => snapshot
function activePush() {
  const { id, devices, failed, current } = snapshot
  return id && id === localDevice() && !failed && !devices.find(device => device.id === id)?.error
    && Notification.permission === 'granted' ? current : null
}
export function subscribePush(listener: () => void) {
  subscribers.add(listener)
  return () => { subscribers.delete(listener) }
}
function publish(value: Snapshot) {
  snapshot = value
  for (const listener of subscribers) listener()
}

const scope = () => new URL('./push/', location.href).href
const deviceKey = () => 'foxwarm_push:' + scope()
export function localDevice(): string | null {
  try { return localStorage.getItem(deviceKey()) } catch { return null }
}
export function platform(): Platform {
  const ua = navigator.userAgent
  return /iPhone|iPod/.test(ua) ? 'iphone' : /iPad/.test(ua) || /Macintosh/.test(ua) && navigator.maxTouchPoints > 1 ? 'ipad'
    : /Android/.test(ua) ? 'android' : 'desktop'
}
export function pushObstacle(): PlainMessageKey | null {
  if (readHostFrame(window.foxwarmFrame)) return 'notifications.push.desktopApp'
  if (!window.isSecureContext) return 'notifications.push.https'
  if ((platform() === 'iphone' || platform() === 'ipad') && !matchMedia('(display-mode: standalone)').matches
    && !(navigator as Navigator & { standalone?: boolean }).standalone) return 'notifications.push.home'
  if (window.top !== window || !navigator.serviceWorker || !window.PushManager || !window.Notification) return 'notifications.push.unsupported'
  if (Notification.permission === 'denied') return 'notifications.permission.blocked'
  return null
}

export async function pushRequest<T = void>(operation: string, body: object): Promise<T> {
  const response = await fetch(`${API_BASE_PATH}/push/${operation}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store',
  })
  if (!response.ok) {
    const detail = await response.json().catch(() => null)
    throw new Error(detail?.error || String(response.status))
  }
  return response.status === 204 ? undefined as T : response.json()
}

export async function pushRegistration() {
  const registration = await navigator.serviceWorker?.getRegistration(scope())
  return registration?.scope === scope() && registration.active?.scriptURL === new URL('worker.js', scope()).href ? registration : undefined
}

async function register() {
  const registration = await navigator.serviceWorker.register(new URL('worker.js', scope()), { scope: scope(), updateViaCache: 'none' })
  const worker = registration.installing || registration.waiting || registration.active
  if (!worker) throw new Error('No worker')
  // The top-level document is intentionally outside this worker's scope.
  if (worker.state !== 'activated') await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => done(false), 15000)
    const done = (ok: boolean) => {
      clearTimeout(timeout)
      worker.removeEventListener('statechange', changed)
      if (ok) resolve(); else reject(new Error('Worker inactive'))
    }
    const changed = () => {
      if (worker.state === 'activated' || worker.state === 'redundant') done(worker.state === 'activated')
    }
    worker.addEventListener('statechange', changed)
    changed()
  })
  return registration
}

function keyBytes(key: string) {
  return Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))
}
function matches(subscription: PushSubscription, publicKey: string) {
  const remote = keyBytes(publicKey)
  const local = subscription.options.applicationServerKey
  if (!local) return true // Some browsers omit the key on an existing subscription.
  const bytes = new Uint8Array(local)
  return bytes.length === remote.length && bytes.every((value, index) => value === remote[index])
}

// Serialize page refreshes and explicit changes, including the focus change triggered by a permission prompt.
let changes = Promise.resolve()
function change(action: () => Promise<void>) {
  const run = changes.then(action)
  changes = run.catch(error => publish({ ...snapshot, failed: true, unreadable: error?.message === 'unreadable' }))
  return run
}
async function forget(id: string) {
  if (localDevice() !== id) return
  const reg = await pushRegistration()
  await (await reg?.pushManager.getSubscription())?.unsubscribe()
  for (const n of await reg?.getNotifications?.().catch(() => []) ?? []) n.close()
  localStorage.removeItem(deviceKey())
  publish({ current: null, id: null, devices: snapshot.devices.filter(d => d.id !== id), failed: false })
}

async function refresh(choices: PushChoices, updates?: Partial<Pick<PushPreferences, 'completion' | 'preview'>>) {
  const id = localDevice()
  const sub = id ? await (await pushRegistration())?.pushManager.getSubscription() : null
  const status = await pushRequest<Status>('status', { id, endpoint: sub?.endpoint })
  if (id !== localDevice()) return
  let current = status.current
  if (id && (!current || !status.matches || !sub || Notification.permission !== 'granted' || !status.publicKey
    || !matches(sub, status.publicKey) || sub.expirationTime != null && sub.expirationTime <= Date.now())) {
    if (current || status.devices.some(device => device.id === id)) await pushRequest('remove', { id })
    await forget(id)
    current = null
  }
  if (current) {
    const preferences = { ...current, ...choices, locale: getLocale(), ...updates }
    const last = status.devices.find(d => d.id === id)?.updated ?? 0
    if (JSON.stringify(current) !== JSON.stringify(preferences) || Date.now() - last > 86400000) {
      await pushRequest('preferences', { id, preferences })
      current = preferences
    }
  }
  publish({ id: current ? id : null, current, devices: status.devices.filter(d => current || d.id !== id), failed: false })
}
export function refreshPush(choices: PushChoices, updates?: Partial<Pick<PushPreferences, 'completion' | 'preview'>>) {
  return change(() => refresh(choices, updates))
}
export async function enablePush(choices: PushChoices) {
  // iOS requires a direct tap; ask before yielding to any server request.
  if (pushObstacle() || await Notification.requestPermission() !== 'granted') throw new Error('Permission')
  return change(async () => {
    const [{ publicKey }, reg] = await Promise.all([pushRequest<{ publicKey: string }>('prepare', {}), register()])
    const existing = await reg.pushManager.getSubscription()
    if (existing) await existing.unsubscribe()
    const sub = await reg.pushManager.subscribe({ applicationServerKey: keyBytes(publicKey), userVisibleOnly: true })
    try {
      const { id } = await pushRequest<{ id: string }>('subscribe', {
        publicKey, endpoint: sub.endpoint, expirationTime: sub.expirationTime, ...sub.toJSON().keys, platform: platform(),
        preferences: { ...choices, locale: getLocale(), completion: true, preview: false },
      })
      localStorage.setItem(deviceKey(), id)
    } catch (error) {
      await sub.unsubscribe()
      throw error
    }
    await refresh(choices)
  })
}
export function removePush(id: string) {
  return change(async () => {
    await pushRequest('remove', { id })
    await forget(id)
    publish({ ...snapshot, devices: snapshot.devices.filter(device => device.id !== id), failed: false })
  })
}
export async function testPush(choices: PushChoices) {
  try { await pushRequest('test', { id: snapshot.id }) }
  finally { await refreshPush(choices) }
}
export async function disconnectPush() {
  const id = localDevice()
  if (id) await removePush(id).catch(() => forget(id))
}

export async function pushCovers(session: string, event: number | 'question') {
  const { id } = snapshot
  const current = activePush()
  if (!current || (event !== 'question' && !current.completion)) return false
  const target = event === 'question' ? { kind: event } : { result: String(event) }
  return pushRequest<{ covered: boolean }>('covered', { id, session, ...target }).then(r => r.covered, () => false)
}
