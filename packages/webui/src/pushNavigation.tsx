import { useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { isMember, ScopedWebUiContext } from './memberAccess'
import { useI18n } from './i18n/react'
import { localDevice, pushRegistration, pushRequest } from './pushDevice'
import { listenForPush, takePushArrival } from './pushArrival'
import NoticeToast from './components/NoticeToast'

type Arrival = { session: string; topic: string; kind: 'result' | 'approval' | 'question'; request: string | null; seen: boolean }
let requested: Arrival | null = null
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
const current = () => requested
export function usePushTarget() { return useSyncExternalStore(subscribe, current) }
export function clearPushTarget(target: Arrival) {
  if (requested === target) { requested = null; listeners.forEach(listener => listener()) }
}

/**
 * Either the worker focuses this window, or it opens a mount-relative URL with an opaque target.
 * `launched` is the latter: the page began with the notification, so there is nothing to return to.
 */
export function usePushNavigation(open: (target: Arrival, launched: boolean) => void, ready = true) {
  const { t } = useI18n()
  const openRef = useRef(open)
  openRef.current = open
  const [notice, setNotice] = useState<'handled' | 'missing' | null>(null)
  useEffect(() => {
    if (!notice) return
    const dismiss = setTimeout(() => setNotice(null), 4000)
    return () => clearTimeout(dismiss)
  }, [notice])
  const latest = useRef('')
  useEffect(() => {
    if (!ready || window !== window.top) return
    const navigate = async (target: string, launched = false) => {
      latest.current = target
      const arrival = await pushRequest<Arrival>('resolve', { target }).catch(() => null)
      if (latest.current !== target) return
      if (!arrival) { setNotice('missing'); return }
      setNotice(arrival.kind !== 'result' && !arrival.request ? 'handled' : null)
      requested = arrival.request ? arrival : null
      openRef.current(arrival, launched)
      listeners.forEach(listener => listener())
    }
    const stop = listenForPush(target => void navigate(target))
    const target = takePushArrival()
    if (target) void navigate(target, true)
    return stop
  }, [ready])
  return notice && <NoticeToast over={notice === 'handled'} onClose={() => setNotice(null)}>{t(notice === 'handled' ? 'notifications.push.handled' : 'notifications.push.missing')}</NoticeToast>
}

// Check only this registration's still-displayed notifications. Match the exact event, so
// an answer or read receipt cannot close a newer notification that replaced the same tag.
let cleanup: ReturnType<typeof setTimeout> | undefined
export function cleanPushNotifications(displayed?: { session: string; request: string }) {
  if (!localDevice()) return
  if (cleanup && !displayed) return
  const check = async () => {
    const registration = await pushRegistration()
    if (!registration?.getNotifications) return
    for (const notification of await registration.getNotifications()) {
      const target = notification.data?.target
      if (!target) continue
      const arrival = await pushRequest<Arrival>('resolve', { target }).catch((error: Error) => error.message === '404' ? null : undefined)
      if (arrival === null || arrival && (arrival.seen || arrival.kind !== 'result' && !arrival.request
        || displayed && displayed.session === arrival.session && displayed.request === arrival.request)) notification.close()
    }
  }
  if (displayed) void check().catch(() => {})
  else cleanup = setTimeout(() => { cleanup = undefined; void check().catch(() => {}) }, 500)
}

/** A retained hidden chat, a collapsed dock and a covered mobile pane are not a view. */
export function useDisplayedRequest(session?: string, request?: string, fullCard = false) {
  const guest = useContext(ScopedWebUiContext) && !isMember()
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const element = ref.current
    if (guest || !element || !session || !request || typeof IntersectionObserver === 'undefined') return
    let reported = false
    let visible = false
    // The composer overlays the scroller. A card can move out from behind it without
    // crossing an intersection threshold. Recheck only cards that were covered.
    const timeline = fullCard ? element.closest('.foxwarm-chat-messages') : null
    const recheck = () => {
      observer.unobserve(element)
      observer.observe(element)
    }
    const report = () => {
      if (reported || !visible || document.visibilityState !== 'visible') return
      const rect = element.getBoundingClientRect()
      const top = Math.max(0, rect.top), bottom = Math.min(window.innerHeight, rect.bottom)
      if (bottom <= top || !element.contains(document.elementFromPoint(rect.left + rect.width / 2, (top + bottom) / 2))) {
        timeline?.addEventListener('scroll', recheck, { once: true })
        return
      }
      reported = true
      void pushRequest('seen', { session, request }).catch(() => { reported = false })
      cleanPushNotifications({ session, request })
    }
    const observer = new IntersectionObserver(entries => {
      const entry = entries[entries.length - 1]
      visible = entry.isIntersecting && (!fullCard || entry.intersectionRatio >= 0.999)
      report()
    }, { threshold: fullCard ? 0.999 : 0 })
    observer.observe(element)
    document.addEventListener('visibilitychange', report)
    window.addEventListener('focus', report)
    return () => {
      observer.disconnect()
      timeline?.removeEventListener('scroll', recheck)
      document.removeEventListener('visibilitychange', report)
      window.removeEventListener('focus', report)
    }
  }, [session, request, guest, fullCard])
  return ref
}
