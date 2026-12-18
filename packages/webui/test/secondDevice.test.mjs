// Pure parts of connecting a second device: New nodes' address checks and the Node switch an
// Activity's own selections make.
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost', href: 'http://localhost/', search: '', hash: '' }, setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {} }

async function load(entry) {
  const result = await build({ entryPoints: [fileURLToPath(new URL(entry, import.meta.url))], bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent' })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

const { loopbackHost, addressWithHost } = await load('../src/nodeSetupAddress.ts')
const { activityNodeSwitch } = await load('../src/components/conversationActivity.ts')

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

const select = (id, before, after, extra = {}) => ({ role: 'tool', parts: [{ functionResponse: { tool_use_id: id, name: 'ctl', response: {}, __meta: { target: { source: 'builtin', name: 'node', action: 'select', node: before, ...extra }, placementAfter: after ? { node: after } : undefined } } }] })
const exec = (id, node, after) => ({ role: 'tool', parts: [{ functionResponse: { tool_use_id: id, name: 'ctl', response: {}, __meta: { target: { source: 'node', name: 'exec', node }, placementAfter: { node: after } } } }] })

test('an Activity reports the Node its own selections moved the Session to', () => {
  assert.equal(activityNodeSwitch([select('a', 'master', 'worker-one'), exec('b', 'worker-one', 'worker-one')]), 'worker-one')
  assert.equal(activityNodeSwitch([select('a', 'master', 'one'), select('b', 'one', 'two')]), 'two')
  // A failed selection leaves the Session where it was; moving away and back is no move.
  assert.equal(activityNodeSwitch([select('a', 'master', 'master')]), null)
  assert.equal(activityNodeSwitch([select('a', 'master', 'one'), select('b', 'one', 'master')]), null)
  // A tool run on another Node by ID names that Node as its target without moving the Session.
  assert.equal(activityNodeSwitch([exec('a', 'worker-one', 'master')]), null)
  assert.equal(activityNodeSwitch([select('a', 'master', 'one', { action: 'list' })]), null)
  // A runtime without master records no Node after a call while the Session has none.
  assert.equal(activityNodeSwitch([select('a', 'one', undefined)]), null)
})
