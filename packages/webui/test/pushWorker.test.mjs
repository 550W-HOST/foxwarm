import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { MessageChannel } from 'node:worker_threads'

const script = await readFile(new URL('../public/push/worker.js', import.meta.url), 'utf8')
const root = 'https://example.org/work/'
const target = 'a'.repeat(32)
function worker(windows = []) {
  const handlers = {}, shown = [], opened = []
  const self = {
    clients: { matchAll: async () => windows, openWindow: async url => opened.push(url) },
    registration: { scope: root + 'push/', showNotification: async (title, options) => shown.push({ title, ...options }) },
    addEventListener: (name, handler) => { handlers[name] = handler },
  }
  runInNewContext(script, { self, URL, MessageChannel, setTimeout })
  function dispatch(type, event) {
    let pending
    handlers[type]({ ...event, waitUntil: promise => { pending = promise } })
    return pending
  }
  return { handlers, shown, opened, dispatch }
}

test('push shows the supplied visible text and a cold click opens the same mount only', async () => {
  const w = worker([{ frameType: 'top-level', url: 'https://example.org/other/' }])
  assert.equal(w.handlers.fetch, undefined)
  await w.dispatch('push', { data: { json: () => ({ title: 'Question', body: 'Release', target, tag: 'event' }) } })
  const [notification] = w.shown
  assert.equal(notification.body, 'Release')
  assert.equal(notification.icon, root + 'icon-192.png')
  await w.dispatch('notificationclick', { notification: { ...notification, close() {} } })
  await w.dispatch('notificationclick', { notification: { data: { target: 'https://elsewhere.example' }, close() {} } })
  assert.deepEqual(w.opened, [root + '#push=' + target, root])
})

test('an open conversation handles a click without navigating the page', async () => {
  const received = []
  const w = worker([{ frameType: 'top-level', url: root, focus() { received.push('focus') }, postMessage(message, [port]) {
    received.push(message.target); port.postMessage(true); port.close()
  } }])
  await w.dispatch('notificationclick', { notification: { data: { target }, close() {} } })
  assert.deepEqual(received, [target, 'focus'])
  assert.deepEqual(w.opened, [])
})

test('an accepted click never opens a duplicate window when focus fails', async () => {
  const w = worker([{ frameType: 'top-level', url: root, async focus() { throw Error('No activation') },
    postMessage(_, [port]) { port.postMessage(true); port.close() } }])
  await w.dispatch('notificationclick', { notification: { data: { target }, close() {} } })
  assert.deepEqual(w.opened, [])
})

test('the sign-in page can keep the target before focus consumes the click', async () => {
  let pending, focused
  const w = worker([{ frameType: 'top-level', url: root + 'login.html', focus() { focused = pending }, postMessage(message, [port]) {
    pending = message.target; port.postMessage(true); port.close()
  } }])
  await w.dispatch('notificationclick', { notification: { data: { target }, close() {} } })
  assert.equal(focused, target)
  assert.deepEqual(w.opened, [])
})
