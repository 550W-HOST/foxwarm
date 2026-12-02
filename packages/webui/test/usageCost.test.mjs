import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const bundle = await build({ entryPoints: [new URL('../src/usageCost.ts', import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent' })
const { formatUsdCost, formatUsdCostCompact } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`)

test('USD estimates use magnitude-based precision in full and compact displays', () => {
  for (const [value, full, compact] of [
    [0, '$0.00', '$0.00'],
    [0.00004, '<$0.0001', '<$0.0001'],
    [0.0006, '$0.0006', '$0.0006'],
    [0.00573, '$0.0057', '$0.0057'],
    [0.008, '$0.008', '$0.008'],
    [0.05, '$0.05', '$0.05'],
    [0.5, '$0.50', '$0.50'],
    [0.0573, '$0.057', '$0.057'],
    [0.573, '$0.57', '$0.57'],
    [1, '$1.00', '$1.00'],
    [29.3017, '$29.30', '$29.30'],
    [99.996, '$100.00', '$100'],
    [100, '$100.00', '$100'],
    [2211.1691, '$2,211.17', '$2,211'],
  ]) {
    assert.equal(formatUsdCost(value), `${full} USD`, `full: ${value}`)
    assert.equal(formatUsdCostCompact(value), compact, `compact: ${value}`)
  }
})
