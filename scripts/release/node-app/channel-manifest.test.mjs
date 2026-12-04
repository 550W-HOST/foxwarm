import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { channelManifest } from './channel-manifest.mjs'

const commit = 'a'.repeat(40)

function fixture(t, { windows = 'foxwarm-node-win-x64-setup-latest-v3.exe', macos = 'foxwarm-node-osx-arm64-latest-v3.zip' } = {}) {
  const downloads = fs.mkdtempSync(path.join(os.tmpdir(), 'fw-node-app-manifest-'))
  t.after(() => fs.rmSync(downloads, { recursive: true, force: true }))
  const summaries = {}
  for (const [platform, file, content] of [['windows', windows, 'setup bytes'], ['macos', macos, 'zip bytes!']]) {
    fs.writeFileSync(path.join(downloads, file), content)
    const sha256 = createHash('sha256').update(content).digest('hex')
    fs.writeFileSync(path.join(downloads, file + '.sha256'), `${sha256}  ${file}\n`)
    summaries[platform] = { version: '0.9.9', build: 1800000000, sha256 }
  }
  // Other channels in the same directory are not app files.
  fs.writeFileSync(path.join(downloads, 'native-cli-node-latest-v3.tar.gz'), 'cli')
  return { downloads, summaries }
}

test('the manifest names both qualified channel files with their digests and sizes', t => {
  const { downloads, summaries } = fixture(t)
  const { name, manifest } = channelManifest({ downloads, summaries, commit })
  assert.equal(name, 'foxwarm-node-latest-v3.json')
  assert.deepEqual(manifest, {
    protocol: 3,
    version: '0.9.9',
    build: 1800000000,
    commit,
    windows: { file: 'foxwarm-node-win-x64-setup-latest-v3.exe', sha256: summaries.windows.sha256, bytes: 11 },
    macos: { file: 'foxwarm-node-osx-arm64-latest-v3.zip', sha256: summaries.macos.sha256, bytes: 10 },
  })
})

test('mismatched builds, channels, digests and sidecars are refused', t => {
  const { downloads, summaries } = fixture(t)
  assert.throws(() => channelManifest({ downloads, summaries: { ...summaries, macos: { ...summaries.macos, build: 1 } }, commit }), /macos build/)
  assert.throws(() => channelManifest({ downloads, summaries: { ...summaries, macos: { ...summaries.macos, version: '0.9.8' } }, commit }), /macos build/)
  assert.throws(() => channelManifest({ downloads, summaries: { ...summaries, windows: { ...summaries.windows, sha256: '0'.repeat(64) } }, commit }), /windows summary/)
  assert.throws(() => channelManifest({ downloads, summaries, commit: 'main' }), /commit/)
  fs.appendFileSync(path.join(downloads, 'foxwarm-node-osx-arm64-latest-v3.zip'), 'changed')
  assert.throws(() => channelManifest({ downloads, summaries, commit }), /sha256 does not match/)

  const other = fixture(t, { macos: 'foxwarm-node-osx-arm64-latest-v4.zip' })
  assert.throws(() => channelManifest({ ...other, commit }), /different protocol channels/)
  const missing = fixture(t)
  fs.rmSync(path.join(missing.downloads, 'foxwarm-node-win-x64-setup-latest-v3.exe'))
  assert.throws(() => channelManifest({ ...missing, commit }), /one windows channel file/)
})
