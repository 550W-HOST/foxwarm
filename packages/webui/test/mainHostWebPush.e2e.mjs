// Exercise the browser/installation boundary without contacting a vendor push service.
import assert from 'node:assert/strict'
import test from 'node:test'
import { chooseManagementSection, createHostFixture, until } from './mainHostFixture.mjs'

test('a browser explicitly opts in; the push-only worker survives reload and remote removal stays off', async () => {
  const host = await createHostFixture('web-push', {
    onPage: page => page.evaluateOnNewDocument(() => {
      Object.defineProperty(Notification, 'permission', { get: () => 'granted' })
      Notification.requestPermission = async () => 'granted'
      const encode = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
      PushManager.prototype.subscribe = async function ({ applicationServerKey, userVisibleOnly }) {
        if (!userVisibleOnly || applicationServerKey.length !== 65) throw Error('Invalid subscription')
        const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey'])
        const keys = { p256dh: encode(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))), auth: encode(crypto.getRandomValues(new Uint8Array(16))) }
        localStorage.setItem('synthetic-subscription', JSON.stringify({ keys, key: [...applicationServerKey] }))
        return this.getSubscription()
      }
      PushManager.prototype.getSubscription = async () => {
        const saved = JSON.parse(localStorage.getItem('synthetic-subscription'))
        return saved && {
          endpoint: 'https://web.push.apple.com/synthetic', options: { applicationServerKey: new Uint8Array(saved.key).buffer },
          expirationTime: null, toJSON: () => ({ keys: saved.keys }),
          unsubscribe: async () => { localStorage.removeItem('synthetic-subscription'); return true },
        }
      }
    }),
  })
  try {
    await host.start()
    await host.save({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9', models: ['wire'] } } })
    await host.api('POST', '/api/webui/settings', { mode: 'full' })
    const page = await host.openApp()
    await page.setViewport({ width: 1360, height: 860 })
    const open = async () => {
      await page.waitForSelector('[data-sidebar-nav="management"]', { visible: true })
      await page.click('[data-sidebar-nav="management"]')
      await chooseManagementSection(page, 'notifications')
      await page.waitForSelector('[data-push-settings]', { visible: true })
    }
    await open()
    const scopes = () => page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).map(reg => reg.scope))
    assert.deepEqual(await scopes(), [])
    await page.click('[data-push-settings="off"] button')
    await page.waitForSelector('[data-push-settings="on"]', { visible: true })
    assert.deepEqual(await scopes(), [host.origin + '/push/'])
    assert.equal(await page.evaluate(() => navigator.serviceWorker.controller), null)
    const status = async id => (await host.api('POST', '/api/push/status', { id })).body
    const { id } = (await status()).devices[0]
    assert.equal((await status(id)).current.preview, false)
    assert.equal((await status(id)).current.completion, true)
    await page.click('[data-push-settings] label:last-of-type [role="switch"]')
    await until(async () => (await status(id)).current.preview, 'saved preview')
    await page.evaluate(async () => {
      await caches.open('foxwarm-webui-v123456')
      await caches.open('other-application')
    })
    await page.reload({ waitUntil: 'networkidle0' })
    assert.deepEqual(await scopes(), [host.origin + '/push/'])
    assert.deepEqual(await page.evaluate(() => caches.keys()), ['other-application'])
    assert.equal((await host.api('POST', '/api/push/remove', { id })).status, 204)
    await page.reload({ waitUntil: 'networkidle0' })
    await page.waitForFunction(() => !localStorage.getItem('synthetic-subscription'))
    assert.deepEqual((await status()).devices, [])
  } finally { await host.cleanup() }
})
