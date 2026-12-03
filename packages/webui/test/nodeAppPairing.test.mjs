import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const sourcePath = new URL('../src/nodeAppPairing.ts', import.meta.url).pathname
const bundle = await build({ entryPoints: [sourcePath], bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent' })
const { nodeAppPairingLink, nodeAppPlatform, uniqueNodeName } =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`)

const decode = link => {
  const url = new URL(link)
  assert.equal(url.protocol, 'foxwarm-node:')
  assert.equal(url.host, 'pair')
  const payload = url.searchParams.get('p')
  assert.match(payload, /^[A-Za-z0-9_-]+$/, 'unpadded base64url')
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
}

test('the pairing link carries exactly the returned payload as unpadded base64url UTF-8 JSON', () => {
  const pairing = { type: 'foxwarm-node', version: 1, baseUrl: 'https://foxwarm.example.com/prefix', nodeId: 'windows-pc', authToken: 'a'.repeat(64) }
  const link = nodeAppPairingLink(pairing)
  assert.ok(link.startsWith('foxwarm-node://pair?p='))
  assert.deepEqual(decode(link), pairing)
  assert.equal(link.slice('foxwarm-node://pair?p='.length), Buffer.from(JSON.stringify(pairing)).toString('base64url'))
  // Characters outside ASCII and those base64 maps to + and / survive the round trip.
  const unusual = { ...pairing, baseUrl: 'https://例子.example/路径?>>', nodeId: 'n~~~' }
  assert.deepEqual(decode(nodeAppPairingLink(unusual)), unusual)
})

test('only the reported Windows and macOS platforms name an app platform', () => {
  assert.equal(nodeAppPlatform('win32'), 'windows')
  assert.equal(nodeAppPlatform('darwin'), 'macos')
  assert.equal(nodeAppPlatform('linux'), null)
  assert.equal(nodeAppPlatform(undefined), null)
})

test('the suggested app Node name is the first one no listed Node uses', () => {
  assert.equal(uniqueNodeName('windows-pc', ['master', 'laptop']), 'windows-pc')
  assert.equal(uniqueNodeName('windows-pc', ['windows-pc']), 'windows-pc-2')
  assert.equal(uniqueNodeName('mac', ['mac', 'mac-2', 'mac-4']), 'mac-3')
})
