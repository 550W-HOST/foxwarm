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

// Main records placementBefore only on a call that moved the Session; real dispatch, including
// repeated and failed selections and ToolScript, is covered by mainHostSecondDevice.e2e.mjs.
const moved = (id, before, after) => ({ role: 'tool', parts: [{ functionResponse: { tool_use_id: id, name: 'ctl', response: {}, __meta: { placementBefore: before ? { node: before } : {}, placementAfter: after ? { node: after } : {} } } }] })
const stayed = (id, node) => ({ role: 'tool', parts: [{ functionResponse: { tool_use_id: id, name: 'exec', response: {}, __meta: { target: { source: 'node', name: 'exec', node: 'elsewhere' }, placementAfter: { node } } } }] })

test('an Activity reports the Node its calls moved the Session to', () => {
  assert.equal(activityNodeSwitch([moved('a', 'master', 'worker-one'), stayed('b', 'worker-one')]), 'worker-one')
  assert.equal(activityNodeSwitch([moved('a', 'worker-one', 'master')]), 'master')
  assert.equal(activityNodeSwitch([moved('a', 'master', 'one'), moved('b', 'one', 'two')]), 'two')
  // Moving away and back is no move; calls that didn't move the Session say nothing.
  assert.equal(activityNodeSwitch([moved('a', 'master', 'one'), moved('b', 'one', 'master')]), null)
  assert.equal(activityNodeSwitch([stayed('a', 'master')]), null)
  // A runtime without master: a move to no Node isn't shown, a move from none is.
  assert.equal(activityNodeSwitch([moved('a', 'one', undefined)]), null)
  assert.equal(activityNodeSwitch([moved('a', undefined, 'one')]), 'one')
})
