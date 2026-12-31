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

const { loopbackHost, addressWithHost, networkAccessView, usesOwnListener, usesPublicListener, waitsForSwitch, blockedElsewhere } = await load('../src/nodeSetupAddress.ts')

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
  const listener = { localOnly: true, configurable: true, networkAddresses: ['192.168.1.20'], port: 3001 }
  window.location.origin = 'http://127.0.0.1:3001'
  for (const address of ['http://127.0.0.1:3001', 'http://localhost:3001', 'http://192.168.1.20:3001']) assert.equal(usesOwnListener(address, listener), true, address)
  for (const address of ['https://fox.example.com', 'http://192.168.1.30:3001', 'http://192.168.1.20:8080', 'https://192.168.1.20:3001', '']) assert.equal(usesOwnListener(address, listener), false, address)
  window.location.origin = 'http://localhost'
})

const loopback = ['http://127.0.0.1:3001', 'http://localhost:3001', 'https://localhost', 'http://[::1]:3001']
const base = { localOnly: true, configurable: true, networkAddresses: ['192.168.1.20'], publicAddresses: [], port: 3001 }

test('a pairing code for another computer never carries a loopback address', () => {
  const open = { ...base, localOnly: false, networkAccess: { open: true, saved: true } }
  for (const origin of ['http://127.0.0.1:3001', 'http://192.168.1.20:3001', 'https://fox.example.com']) {
    window.location.origin = origin
    for (const listener of [undefined, open, { ...base, networkAccess: null }, { ...base, networkAccess: { open: false, saved: false } }])
      for (const address of loopback) assert.equal(blockedElsewhere(address, listener), true, `${address} at ${origin}`)
    for (const address of ['http://192.168.1.20:3001', 'https://fox.example.com']) assert.equal(blockedElsewhere(address, open), false, address)
  }
  window.location.origin = 'http://localhost'
})

test('a network address waits for the switch while Main accepts only this computer', () => {
  window.location.origin = 'http://127.0.0.1:3001'
  const off = { ...base, networkAccess: { open: false, saved: false } }
  for (const address of ['http://192.168.1.20:3001', 'http://127.0.0.1:3001']) assert.equal(waitsForSwitch(address, off), true, address)
  assert.equal(blockedElsewhere('http://192.168.1.20:3001', off), true)
  assert.equal(blockedElsewhere('https://192.168.1.20:3001', off), false)
  assert.equal(waitsForSwitch('http://127.0.0.1:3001', { ...off, localOnly: false }), false)
  window.location.origin = 'http://localhost'
})

test('no credential is created for the public listener, wherever the page is open', () => {
  const facts = { ...base, networkAddresses: [], publicNetwork: true, publicAddresses: ['203.0.113.9'] }
  for (const [origin, listener] of [
    // The switch is on, only the advice is left after a restart, or the page is open elsewhere.
    ['http://127.0.0.1:3001', { ...facts, localOnly: false, networkAccess: { open: true, saved: true, offOnly: true } }],
    ['http://127.0.0.1:3001', { ...facts, networkAccess: null }],
    ['http://203.0.113.9:3001', { ...facts, localOnly: false, networkAccess: null }],
    // Behind a proxy the page's port isn't Main's.
    ['https://fox.example.com', { ...facts, localOnly: false, networkAccess: null }],
  ]) {
    window.location.origin = origin
    assert.equal(usesPublicListener('http://203.0.113.9:3001', listener), true, origin)
    assert.equal(blockedElsewhere('http://203.0.113.9:3001', listener), true, origin)
    for (const address of ['https://203.0.113.9', 'https://203.0.113.9:3001', 'http://203.0.113.9:8080', 'https://fox.example.com']) assert.equal(blockedElsewhere(address, listener), false, address)
  }
  assert.equal(usesPublicListener('http://203.0.113.9', { ...facts, port: 80 }), true)
  assert.equal(usesPublicListener('http://127.0.0.1:3001', facts), false)
  window.location.origin = 'http://localhost'
})
