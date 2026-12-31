// Pure parts of connecting a second device: New nodes' address checks.
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost', href: 'http://localhost/', search: '', hash: '' }, setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {} }

async function load(entry) {
  const result = await build({ entryPoints: [fileURLToPath(new URL(entry, import.meta.url))], bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent' })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

const { loopbackHost, addressWithHost, networkAccessView, usesOwnListener, usesPublicListener, waitsForNetwork } = await load('../src/nodeSetupAddress.ts')

test('loopback addresses are recognized by host', () => {
  for (const [address, host] of [
    ['http://127.0.0.1:3001', '127.0.0.1'], ['http://127.1.2.3:3001/foxwarm', '127.1.2.3'], ['https://localhost', 'localhost'],
    ['http://LOCALHOST:3001', 'localhost'], ['http://app.localhost:3001', 'app.localhost'], ['http://[::1]:3001', '[::1]'],
  ]) assert.equal(loopbackHost(address), host, address)
  for (const address of ['http://192.168.1.20:3001', 'https://foxwarm.example.com', 'http://127.example.com', 'http://localhost.example.com', 'not a url', 'ftp://127.0.0.1', ''])
    assert.equal(loopbackHost(address), null, address)
})

test('a network address keeps the scheme, port and path of the entered address', () => {
  assert.equal(addressWithHost('http://127.0.0.1:3001', '192.168.1.20'), 'http://192.168.1.20:3001')
  assert.equal(addressWithHost('https://localhost:8443/foxwarm', '10.0.0.5'), 'https://10.0.0.5:8443/foxwarm')
  assert.equal(addressWithHost('not a url', '10.0.0.5'), 'not a url')
})

test('the network switch shows only where it applies', () => {
  const listener = { localOnly: true, configurable: true, networkAddresses: ['192.168.1.20'], networkAccess: { open: false, saved: false } }
  const origin = value => { window.location.origin = value }
  origin('http://127.0.0.1:3001')
  assert.equal(networkAccessView(listener), 'switch')
  assert.equal(networkAccessView(undefined), null, 'Cloud sends no listener')
  assert.equal(networkAccessView({ ...listener, networkAccess: null }), null)
  const exposed = { ...listener, networkAccess: null, publicNetwork: true }
  assert.equal(networkAccessView(exposed), 'public')
  assert.equal(networkAccessView({ ...exposed, publicAddress: 'https://foxwarm.example.com' }), null)
  assert.equal(networkAccessView({ ...exposed, localOnly: false }), null)
  // From another device Main is reachable already.
  origin('http://192.168.1.20:3001')
  assert.equal(networkAccessView(listener), null)
  origin('http://localhost')
})

test('only an address on this computer needs its listener opened', () => {
  const listener = { localOnly: true, configurable: true, networkAddresses: ['192.168.1.20'] }
  window.location.origin = 'http://127.0.0.1:3001'
  for (const address of ['http://127.0.0.1:3001', 'http://localhost:3001', 'http://192.168.1.20:3001']) assert.equal(usesOwnListener(address, listener), true, address)
  for (const address of ['https://fox.example.com', 'http://192.168.1.30:3001', 'https://192.168.1.20', '']) assert.equal(usesOwnListener(address, listener), false, address)
  window.location.origin = 'http://localhost'
})

test('a pairing code waits while its address reaches only this computer', () => {
  window.location.origin = 'http://127.0.0.1:3001'
  const base = { localOnly: true, configurable: true, networkAddresses: [] }
  const off = { ...base, networkAccess: { open: false, saved: false } }
  const onInternet = { ...base, networkAccess: null, publicNetwork: true }
  for (const listener of [off, onInternet]) {
    assert.equal(waitsForNetwork('http://127.0.0.1:3001', listener), true)
    assert.equal(waitsForNetwork('https://fox.example.com', listener), false)
  }
  assert.equal(waitsForNetwork('http://127.0.0.1:3001', { ...off, localOnly: false }), false)
  window.location.origin = 'http://localhost'
})

test('an open Main on the internet hands out neither its public nor a loopback address', () => {
  window.location.origin = 'http://127.0.0.1:3001'
  const listener = { localOnly: false, configurable: true, networkAddresses: ['192.168.1.20'], publicNetwork: true, networkAccess: { open: true, saved: true, publicAddresses: ['203.0.113.9'] } }
  for (const address of ['http://127.0.0.1:3001', 'http://203.0.113.9:3001']) assert.equal(waitsForNetwork(address, listener), true, address)
  for (const address of ['http://192.168.1.20:3001', 'https://203.0.113.9', 'https://fox.example.com']) assert.equal(waitsForNetwork(address, listener), false, address)
  assert.equal(usesPublicListener('http://127.0.0.1:3001', listener), false)
  window.location.origin = 'http://localhost'
})
