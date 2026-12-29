// Keep an opaque notification target through authentication, including the trip to the account site.
const key = () => 'foxwarm_push_arrival:' + new URL('./', location.href).pathname
export function listenForPush(open: (target: string) => void) {
  const receive = (event: MessageEvent) => {
    if (event.data?.type !== 'foxwarm-open-push' || event.origin !== location.origin
      || !/^[a-f0-9]{32}$/.test(event.data.target) || !(event.source instanceof ServiceWorker)
      || event.source.scriptURL !== new URL('./push/worker.js', location.href).href) return
    open(event.data.target)
    event.ports[0]?.postMessage(true)
  }
  navigator.serviceWorker?.addEventListener('message', receive)
  return () => navigator.serviceWorker?.removeEventListener('message', receive)
}
export function keepPushForSignIn() {
  listenForPush(target => sessionStorage.setItem(key(), target))
}
export function capturePushArrival() {
  const target = /^#push=([a-f0-9]{32})$/.exec(location.hash)?.[1]
  if (!target) return
  try {
    sessionStorage.setItem(key(), target)
    history.replaceState(history.state, '', location.pathname + location.search)
  } catch { /* The authenticated page can also consume the fragment directly. */ }
}
export function takePushArrival() {
  let target = /^#push=([a-f0-9]{32})$/.exec(location.hash)?.[1]
  try {
    target ??= sessionStorage.getItem(key()) ?? undefined
    sessionStorage.removeItem(key())
  } catch { /* Storage may be disabled. */ }
  return target && /^[a-f0-9]{32}$/.test(target) ? target : undefined
}
