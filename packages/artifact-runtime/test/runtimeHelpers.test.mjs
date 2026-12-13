import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = path.resolve(packageRoot, '../..')
const sharp = require('sharp')
const { validateArtifactDocument } = require('../../shared/dist/artifacts/registry.js')
const { compileReact } = require('../dist/reactCompiler.js')
const { describeImage } = require('../dist/rasterMetadata.js')

const runtimeRoot = path.join(repoRoot, 'packages/webui/node_modules')
const example = name => fs.readFile(path.join(repoRoot, `skills/${name === 'chart' ? 'data-visualization/examples/training-metrics' : 'react-artifacts/examples/sorting'}.json`), 'utf8').then(JSON.parse)

test('React compilation accepts local source and fixed runtime, rejects Node/network imports without executing source', async () => {
  const doc = await example('react')
  const compiled = await compileReact(doc, runtimeRoot)
  assert.ok(compiled.includes('Insertion sort')); assert.ok(compiled.length > 10000)
  for (const specifier of ['node:fs', 'https://invalid.test/pkg.js', '../../secrets', 'child_process']) {
    await assert.rejects(compileReact({ ...doc, files: { 'App.tsx': `import x from '${specifier}'; export default function App(){return x}` } }, runtimeRoot), /Import not allowed|Source file not found/)
  }
  assert.throws(() => validateArtifactDocument({ ...doc, files: { '../App.tsx': 'export default ()=>null' } }))
})

test('raster metadata describes supported bytes and rejects executable formats', async () => {
  const bytes = await sharp({ create: { width: 40, height: 30, channels: 3, background: '#397eee' } }).png().toBuffer()
  const doc = await describeImage(bytes, 'Diagram', 'A blue test image')
  assert.equal(doc.mimeType, 'image/png')
  assert.equal(doc.width, 40)
  assert.equal(doc.height, 30)
  assert.equal(doc.alt, 'A blue test image')
  await assert.rejects(describeImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), 'unsafe'), /Only PNG/)
})
