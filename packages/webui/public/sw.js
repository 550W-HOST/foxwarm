// Retire the old network-first worker, including for clients that never loaded
// a new copy of the page. It used a timestamp per install. Leave unrelated caches alone.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()))
self.addEventListener('activate', event => event.waitUntil((async () => {
  await self.registration.unregister()
  for (const name of await caches.keys()) {
    if (/^foxwarm-webui-v\d+$/.test(name)) await caches.delete(name)
  }
})()))
