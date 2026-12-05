import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { writePack, readPack, extractPack } from './asset-pack.mjs'

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'foxwarm-assets-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = path.join(root, 'source'), pack = path.join(root, 'foxwarm.assets')
  fs.mkdirSync(source)
  const values = { 'app.js': Buffer.from('export const hello = "compressed text";\n'.repeat(500)), 'image.png': randomBytes(4096), 'empty.txt': Buffer.alloc(0) }
  for (const [name, bytes] of Object.entries(values)) fs.writeFileSync(path.join(source, name), bytes)
  const build = () => writePack(pack, [{ source, prefix: 'webui-dist/assets' }])
  return { root, source, pack, values, build }
}

test('reader rejects invalid bounds and traversal before extraction, and checks original content hashes', t => {
  const f = fixture(t); f.build()
  const original = fs.readFileSync(f.pack), size = Number(original.readBigUInt64LE(8))
  const index = JSON.parse(original.subarray(16, 16 + size)), data = original.subarray(16 + size)
  const replace = entries => {
    const json = Buffer.from(JSON.stringify({ entries })), header = Buffer.from(original.subarray(0, 16))
    header.writeBigUInt64LE(BigInt(json.length), 8)
    fs.writeFileSync(f.pack, Buffer.concat([header, json, data]))
  }
  const entry = index.entries['webui-dist/assets/image.png']
  replace({ '../escaped': entry }); assert.throws(() => extractPack(f.pack, path.join(f.root, 'out')), /Invalid asset entry/)
  assert(!fs.existsSync(path.join(f.root, 'escaped')))
  replace({ image: { ...entry, offset: data.length } }); assert.throws(() => readPack(f.pack), /Invalid asset extent/)
  replace({ image: { ...entry, sha256: '0'.repeat(64) } })
  const pack = readPack(f.pack)
  try { assert.throws(() => pack.read('image'), /Corrupt asset/) } finally { pack.close() }
})
