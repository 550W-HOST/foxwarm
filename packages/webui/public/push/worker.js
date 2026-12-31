// Deliberately outside the app's document scope. No fetch handler or offline cache.
const root = new URL('../', self.registration.scope)
self.addEventListener('push', event => {
  const { title, body, tag, target } = event.data.json()
  event.waitUntil(self.registration.showNotification(title, {
    body, tag, icon: new URL('icon-192.png', root).href, data: { target },
  }))
})

self.addEventListener('notificationclick', event => {
  event.notification.close()
  event.waitUntil(openNotification(event.notification.data?.target))
})

async function openNotification(target) {
  const destination = new URL(root)
  if (typeof target === 'string' && /^[a-f0-9]{32}$/.test(target)) destination.hash = `push=${target}`
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  for (const client of windows) {
    const url = new URL(client.url)
    if (client.frameType !== 'top-level' || url.origin !== root.origin
        || (url.pathname !== root.pathname && url.pathname !== root.pathname + 'login.html')
        || url.searchParams.has('foxwarmEmbed')) continue
    try {
      if (!destination.hash) { await client.focus(); return }
      // Preserve the click's one window action until the page has accepted the target.
      const channel = new MessageChannel()
      const acknowledged = new Promise(resolve => {
        channel.port1.onmessage = () => resolve(true)
        setTimeout(() => resolve(false), 750)
      })
      client.postMessage({ type: 'foxwarm-open-push', target }, [channel.port2])
      if (await acknowledged) {
        try { await client.focus() } catch { /* The page already owns this click. */ }
        return
      }
    } catch { /* the window may have closed */ }
    break
  }
  await self.clients.openWindow(destination.href)
}
